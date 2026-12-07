# Pinned Bicep compiler used to check that committed ARM JSON matches its Bicep source.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
ADD --checksum=sha256:b09ec25a9d376c1f8e33ede6ed22b587f915ad68488d5db77a6f9541748c7f6e --chmod=0755 \
    https://github.com/Azure/bicep/releases/download/v0.48.1/bicep-linux-x64 /usr/local/bin/bicep
ENV DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1 DOTNET_BUNDLE_EXTRACT_BASE_DIR=/tmp/bicep HOME=/tmp
USER 65534:65534
ENTRYPOINT ["/usr/local/bin/bicep"]
