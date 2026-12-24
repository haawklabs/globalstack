# Pinned Bicep compiler used to check that committed ARM JSON matches its Bicep source.
FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
ADD --checksum=sha256:b09ec25a9d376c1f8e33ede6ed22b587f915ad68488d5db77a6f9541748c7f6e --chmod=0755 \
    https://github.com/Azure/bicep/releases/download/v0.48.1/bicep-linux-x64 /usr/local/bin/bicep
ENV DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 DOTNET_BUNDLE_EXTRACT_BASE_DIR=/tmp/bicep HOME=/tmp
USER 65534:65534
ENTRYPOINT ["/usr/local/bin/bicep"]
