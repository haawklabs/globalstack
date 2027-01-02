import pulumi
from pulumi_azure_native import network, resources, storage


def deploy():
    rg = resources.ResourceGroup(
        "group", resource_group_name="rg-gsc-project", location="eastus",
        tags={"stage": "initial"},
    )
    account = storage.StorageAccount(
        "store", account_name="gscprojectstore01", resource_group_name=rg.name,
        location=rg.location, kind="StorageV2", sku={"name": "Standard_LRS"},
        minimum_tls_version="TLS1_2", allow_blob_public_access=False,
    )
    network.VirtualNetwork(
        "net", virtual_network_name="gsc-project-net", resource_group_name=rg.name,
        location=rg.location, address_space={"address_prefixes": ["10.31.0.0/24"]},
    )
    pulumi.export("account", account.name)
