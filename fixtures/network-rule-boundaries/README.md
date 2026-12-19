# Detached network security group comparisons

The plan was fixed before execution, separately from the single-rule repair study. The authors selected the cases. This is a regression fixture, not an independent third-party benchmark.

The collector used a new empty East US resource group and API version 2023-09-01. Each security group started absent. For accepted writes it polled GET until Succeeded and retained the initial PUT status and eight fields per custom rule. For rejections it retained the error code and checked absence by GET. It verified the inventory and owner tag before group deletion and confirmed the group returned 404 afterwards. No network interfaces or workloads were attached. The fixture excludes account identifiers, timestamps and raw headers.

Run the offline test with Node 22 using `node --test packages/conformance/src/network-rule-boundaries.test.mjs`.
