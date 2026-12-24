# Checking storage account properties

On a direct ARM storage account PUT, send `x-globalstack-diagnostics: include`
to check the first level of `properties` against the requested API version.
The response header `x-globalstack-unknown-property-indexes` gives up to 16
zero-based indexes in JavaScript `Object.keys(properties)` order. For example,
with `{"minimumTlsVersion":"TLS1_2","enableExtendedGroups":true}`, the header
is `1` for 2023-04-01 and absent for 2023-05-01. No names or values enter the header.

Azure accepted an unknown field in a storage write. These warnings therefore
leave the HTTP status unchanged. They cover 32 exact versions from the
[pinned ARM schemas](https://github.com/Azure/azure-resource-manager-schemas/tree/cb1973c9871e83bbde092846e6cd9e8793d2aaf4/schemas).
An absent header can also mean there was no matching schema. The check skips
2021-05-01 and 2026-12-01, nested fields, templates and other resource types.
