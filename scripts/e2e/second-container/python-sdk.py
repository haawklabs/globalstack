"""Creates a resource group and a storage account and round-trips a blob with the Azure SDK for Python, by Azure host names."""
import os
from importlib.metadata import version

for package in ("azure-identity", "azure-mgmt-resource", "azure-storage-blob", "azure-core"):
    print(f"version: {package} {version(package)}")

from azure.core.exceptions import ResourceNotFoundError
from azure.core.rest import HttpRequest
from azure.identity import ClientSecretCredential
from azure.mgmt.resource.resources import ResourceManagementClient
from azure.storage.blob import BlobServiceClient

subscription = os.environ["AZURE_SUBSCRIPTION_ID"]
credential = ClientSecretCredential(os.environ["AZURE_TENANT_ID"], os.environ["AZURE_CLIENT_ID"], os.environ["AZURE_CLIENT_SECRET"])
arm = ResourceManagementClient(credential, subscription)
group, account = "gsc-py-rg", "gscpystore01"
account_id = f"/subscriptions/{subscription}/resourceGroups/{group}/providers/Microsoft.Storage/storageAccounts/{account}"

state = arm.resource_groups.create_or_update(group, {"location": "eastus"}).properties.provisioning_state
assert state == "Succeeded", state
print("ok: resource group created")

created = arm.resources.begin_create_or_update_by_id(
    account_id, {"location": "eastus", "kind": "StorageV2", "sku": {"name": "Standard_LRS"}}, api_version="2023-05-01").result()
assert created.name == account, created.name
print("ok: storage account created")

# The storage listeners take Shared Key, not the local bearer token, so the blob client signs with an account key.
keys = arm.send_request(HttpRequest("POST", f"https://management.azure.com{account_id}/listKeys?api-version=2023-05-01"))
keys.raise_for_status()
blobs = BlobServiceClient(f"https://{account}.blob.core.windows.net",
                          credential={"account_name": account, "account_key": keys.json()["keys"][0]["value"]})
container = blobs.create_container("data")
container.upload_blob("hello.txt", b"hello from python")
body = container.download_blob("hello.txt").readall()
assert body == b"hello from python", body
blob = container.get_blob_client("hello.txt")
blob.upload_blob(b"updated", overwrite=True)
assert blob.download_blob().readall() == b"updated"
blob.delete_blob()
try:
    blob.download_blob()
except ResourceNotFoundError as error:
    assert error.status_code == 404
else:
    raise AssertionError("deleted blob was still readable")
blob.upload_blob(b"recovered")
assert blob.download_blob().readall() == b"recovered"
print("ok: blob created, updated, deleted and recreated")

arm.resource_groups.begin_delete(group).result()
assert arm.resource_groups.check_existence(group) is False
print("ok: resource group deleted")
print("rehearsal: completed")
