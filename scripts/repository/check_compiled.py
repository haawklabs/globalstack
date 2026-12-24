"""Compile fixtures in disposable directories with no host credentials or Docker socket."""
from pathlib import Path
import shutil
from subprocess import check_output, run
from tempfile import TemporaryDirectory

GO = "golang@sha256:ea47ee45f1284d60f9cc09cb2c3bb4f508c256b640bd8bb30342ff13d1adcb52"
DOTNET = "mcr.microsoft.com/dotnet/sdk@sha256:1b955f179b02df4f0eb5fadedaa898cbe44d620a64aab52eec72c8e91d1355b5"
MAVEN = "maven@sha256:99e61abcff91a9b1333463bd8451fb18495d6eba9250ac66a338b518f8278320"
ARTEMIS = "apache/artemis@sha256:69feac4bc8f736f2fefeb58312858f97cd8eb6b483aa69952529cb20b78da9d3"

# Maven Central drops or throttles some downloads. -U keeps a failed lookup from being reused.
MAVEN_FETCH = """
    attempt=1
    until mvn -B -ntp -U org.apache.maven.plugins:maven-dependency-plugin:3.8.1:copy-dependencies; do
        test "$attempt" -lt 3
        attempt=$((attempt + 1))
        sleep "${MAVEN_RETRY_DELAY:-20}"
    done
"""


def compile_project(group, directory, files):
    with TemporaryDirectory() as tmp:
        for path in files:
            shutil.copyfile(path, Path(tmp, path.name))
        docker = ["docker", "run", "--rm", "-v", f"{tmp}:/input:ro", "-w", "/build"]
        if group == "go":
            if (directory / "go.mod") not in files:
                raise ValueError(f"No go.mod for {directory}")
            run([*docker, GO, "sh", "-ec", """
                cp /input/* .
                unformatted=$(gofmt -l .)
                test -z "$unformatted" || { echo "$unformatted"; exit 1; }
                go mod download
                go mod verify
                go vet -mod=readonly ./...
                go test -mod=readonly ./...
                go build -mod=readonly ./...
                cmp go.mod /input/go.mod
                cmp go.sum /input/go.sum
            """], check=True)
        elif group == "dotnet":
            run([*docker, DOTNET, "sh", "-ec",
                 "cp /input/* . && dotnet build -c Release -warnaserror -p:NuGetAuditMode=all"], check=True)
        elif directory == Path("experiments/production-scenarios/fixtures/service-bus-core"):
            container = check_output(["docker", "create", ARTEMIS], text=True).strip()
            try:
                run(["docker", "cp", f"{container}:/opt/artemis/lib", tmp], check=True)
            finally:
                run(["docker", "rm", container], check=True)
            run([*docker, "--network", "none", MAVEN, "sh", "-ec",
                 "javac -proc:none -cp '/input/lib/*' -d . /input/*.java"], check=True)
        else:
            run([*docker, MAVEN, "sh", "-ec", f"""
                cp /input/* .
                {MAVEN_FETCH}
                javac -proc:none -cp 'target/dependency/*' -d . ./*.java
            """], check=True)
