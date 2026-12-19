"""Run against a disposable local emulator using the Azure Python client libraries."""

import base64
import json
import os
import subprocess
import tempfile
import time

import requests
from azure.core.credentials import AccessToken
from azure.core.exceptions import ResourceNotFoundError
from azure.core.pipeline.transport import RequestsTransport
from azure.keyvault.certificates import CertificateClient, CertificatePolicy, CertificateContentType
from azure.keyvault.keys import KeyClient
from azure.keyvault.secrets import SecretClient

SERVER = """
import {fork} from 'node:child_process';
import {endpointDefinitions} from './apps/emulator/endpoints.mjs';
const ports = Object.fromEntries(endpointDefinitions.map(({env}) => [env,env==='GLOBALSTACK_IOTHUB_MQTT_PORT'?'off':'0']));
const child = fork('./apps/emulator/server.mjs', [], {execArgv:[],silent:true,env:{
  ...ports,PATH:process.env.PATH,GLOBALSTACK_HOST:'127.0.0.1',GLOBALSTACK_OUTBOUND:'deny',
  GLOBALSTACK_AZURE_PROXY:'strict',GLOBALSTACK_TLS_PORT:'0',GLOBALSTACK_TLS_DIR:process.env.GS_TEST_TLS}});
child.stdout.resume();
child.stderr.pipe(process.stderr);
child.once('message',m=>console.log(JSON.stringify({port:m.ports.arm,ca:m.tls.certificateFile})));
process.stdin.resume();
process.stdin.once('end',()=>child.kill());
child.once('exit',()=>process.exit());
"""


class Local:
    def get_token(self, *scopes, **kwargs):
        return AccessToken("globalstack-local-token", int(time.time()) + 3600)


def exercise(port, ca):
    host = f"http://127.0.0.1:{port}"
    sub = "00000000-0000-0000-0000-000000000000"
    group = f"{host}/subscriptions/{sub}/resourceGroups/gs"
    vault = "gs-cert-test"
    session = requests.Session()
    session.trust_env = False
    for path, data in [
        (group + "?api-version=2022-09-01", {"location": "eastus"}),
        (group + f"/providers/Microsoft.KeyVault/vaults/{vault}?api-version=2023-07-01",
         {"location": "eastus", "properties": {"tenantId": sub, "sku": {"family": "A", "name": "standard"}, "accessPolicies": []}}),
    ]:
        session.put(path, headers={"Authorization": "Bearer globalstack-local-token"}, json=data, timeout=10).raise_for_status()
    session.proxies = {"https": host}
    opts = dict(vault_url=f"https://{vault}.vault.azure.net", credential=Local(), api_version="7.4",
                connection_verify=ca, transport=RequestsTransport(session=session, session_owner=False, connection_verify=ca),
                retry_total=0, connection_timeout=5, read_timeout=25)
    client = CertificateClient(**opts)
    secrets = SecretClient(**opts)
    keys = KeyClient(**opts)
    for name, fmt in [("pem", CertificateContentType.pem), ("pfx", CertificateContentType.pkcs12)]:
        policy = CertificatePolicy(issuer_name="Self", subject="CN=sample.local", content_type=fmt)
        cert = client.begin_create_certificate(name, policy, _polling_interval=0.2).result(timeout=30)
        assert cert.cer and cert.id.startswith(opts["vault_url"] + "/certificates/")
        thumbprint = cert.properties.x509_thumbprint
        assert len(thumbprint) == 20
        version = cert.properties.version
        assert client.get_certificate_version(name, version).cer == cert.cer
        assert keys.get_key(name, version).id == cert.key_id
        secret = secrets.get_secret(name, version)
        assert secret.id == cert.secret_id
        data = secret.value.encode() if name == "pem" else base64.b64decode(secret.value)
        imported = client.import_certificate(name, data, policy=policy)
        assert imported.cer == cert.cer and imported.id != cert.id
        assert imported.properties.x509_thumbprint == thumbprint
        versions = list(client.list_properties_of_certificate_versions(name))
        assert len(versions) == 2 and all(v.x509_thumbprint == thumbprint for v in versions)
        assert keys.get_key(name, version).id == cert.key_id
        assert [v.name for v in client.list_properties_of_certificates()] == [name]
        client.begin_delete_certificate(name).result()
        for get in [client.get_certificate, secrets.get_secret, keys.get_key]:
            try:
                get(name)
            except ResourceNotFoundError:
                continue
            raise AssertionError("linked object remained after deletion")
        client.begin_recover_deleted_certificate(name).result()
        assert client.get_certificate(name).id == imported.id
        client.begin_delete_certificate(name).result()
        client.purge_deleted_certificate(name)
        print(name, "SDK round trip passed")
    session.close()


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("run without -O")
    with tempfile.TemporaryDirectory() as folder, subprocess.Popen(
        ["node", "--input-type=module", "-e", SERVER], env=dict(PATH=os.environ["PATH"], GS_TEST_TLS=folder),
        stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    ) as server:
        try:
            exercise(**json.loads(server.stdout.readline()))
        finally:
            server.stdin.close()
            server.wait(timeout=20)
