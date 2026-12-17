"""Run two independent local AzureRM deployments with a prepopulated provider mirror."""
import concurrent.futures
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading

SERVER = """
import { fork } from 'node:child_process';
import { endpointDefinitions } from './apps/emulator/endpoints.mjs';
const ports = Object.fromEntries(endpointDefinitions.map(({env}) => [env, env === 'GLOBALSTACK_IOTHUB_MQTT_PORT' ? 'off' : '0']));
const child = fork('./apps/emulator/server.mjs', [], {execArgv:[], silent:true, env:{
  ...ports, PATH:process.env.PATH, GLOBALSTACK_HOST:'127.0.0.1', GLOBALSTACK_OUTBOUND:'deny',
  GLOBALSTACK_AZURE_PROXY:'strict', GLOBALSTACK_TLS_PORT:'0', GLOBALSTACK_TLS_DIR:process.env.GS_TEST_TLS}});
child.stdout.resume();
child.stderr.pipe(process.stderr);
child.once('message', m => console.log(JSON.stringify(m.tls)));
process.stdin.resume();
process.stdin.once('end', () => child.kill());
child.once('exit', () => process.exit());
"""

CONFIG = """
terraform {
  required_providers {
    azurerm = { source = "hashicorp/azurerm", version = "= 4.81.0" }
  }
}
provider "azurerm" {
  features {}
  resource_provider_registrations = "none"
  use_cli = false
}
variable "owner" { type = string }
resource "azurerm_resource_group" "same" {
  name     = "parallel-identical"
  location = "eastus"
  tags     = { owner = var.owner }
}
"""


def run(owner, barrier):
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        (root / "main.tf").write_text(CONFIG)
        mirror = str(Path(os.environ["TF_MIRROR"]).resolve(strict=True))
        config = root / "terraform.rc"
        config.write_text('provider_installation {\n  filesystem_mirror {\n    path = ' +
                          json.dumps(mirror) + '\n  }\n}\n')
        base = dict(PATH=os.environ["PATH"], HOME=directory)
        with subprocess.Popen(["node", "--input-type=module", "-e", SERVER],
                              env=dict(base, GS_TEST_TLS=str(root / "tls")),
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
            try:
                tls = json.loads(proc.stdout.readline())
                sub = "00000000-0000-0000-0000-000000000000"
                env = dict(base, ARM_SUBSCRIPTION_ID=sub, ARM_TENANT_ID=sub,
                           ARM_CLIENT_ID="11111111-1111-1111-1111-111111111111",
                           ARM_CLIENT_SECRET="globalstack", SSL_CERT_FILE=tls["certificateFile"],
                           ARM_METADATA_HOSTNAME=f"localhost:{tls['port']}",
                           TF_VAR_owner=owner, TF_CLI_CONFIG_FILE=str(config),
                           TF_INPUT="0", CHECKPOINT_DISABLE="1")

                def terraform(*args):
                    subprocess.run(["terraform", *args], cwd=root, env=env, check=True, timeout=120)

                terraform("init")
                barrier.wait(150)
                terraform("apply", "-auto-approve")
                barrier.wait(150)
                terraform("plan", "-detailed-exitcode")
                barrier.wait(150)
                if owner == "left":
                    terraform("destroy", "-auto-approve")
                barrier.wait(150)
                if owner == "right":
                    terraform("plan", "-detailed-exitcode")
                    terraform("destroy", "-auto-approve")
            except BaseException:
                barrier.abort()
                raise
            finally:
                proc.stdin.close()
                proc.wait(timeout=20)


if __name__ == "__main__":
    sync = threading.Barrier(2)
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        list(pool.map(run, ("left", "right"), (sync, sync)))

