"""What every task tells the agent about its container. Standard library only."""

ENVIRONMENT = """\
You work in a Linux container without internet access. An Azure subscription is reachable from it:
- Azure Resource Manager is at https://management.azure.com. HTTPS_PROXY and the trusted certificate are already set.
- Send `Authorization: Bearer globalstack-local-token` on every request.
- The subscription ID is in AZURE_SUBSCRIPTION_ID.
- python3 and curl are installed. The Azure CLI is not.
"""
