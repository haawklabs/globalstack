import com.azure.core.management.AzureEnvironment;
import com.azure.core.management.profile.AzureProfile;
import com.azure.core.util.BinaryData;
import com.azure.identity.ClientSecretCredentialBuilder;
import com.azure.resourcemanager.resources.ResourceManager;
import com.azure.resourcemanager.storage.StorageManager;
import com.azure.resourcemanager.storage.models.StorageAccountSkuType;
import com.azure.storage.blob.BlobServiceClientBuilder;
import com.azure.storage.blob.models.BlobStorageException;
import com.azure.storage.common.StorageSharedKeyCredential;

class StorageCheck {
    public static void main(String[] args) {
        for (Class<?> type : new Class<?>[]{ResourceManager.class, StorageManager.class,
                ClientSecretCredentialBuilder.class, BlobServiceClientBuilder.class}) {
            var path = type.getProtectionDomain().getCodeSource().getLocation().getPath();
            System.out.println("version: " + path.substring(path.lastIndexOf('/') + 1));
        }
        String subscription = System.getenv("AZURE_SUBSCRIPTION_ID");
        if (!"00000000-0000-0000-0000-000000000000".equals(subscription)
                || !"http://globalstack:4770".equals(System.getenv("HTTPS_PROXY"))) {
            throw new IllegalStateException("Requires the GlobalStack client network");
        }
        String tenant = System.getenv("AZURE_TENANT_ID");
        var credential = new ClientSecretCredentialBuilder().tenantId(tenant)
            .clientId(System.getenv("AZURE_CLIENT_ID")).clientSecret(System.getenv("AZURE_CLIENT_SECRET")).build();
        var profile = new AzureProfile(tenant, subscription, AzureEnvironment.AZURE);
        var groups = ResourceManager.authenticate(credential, profile).withSubscription(subscription).resourceGroups();
        var accounts = StorageManager.authenticate(credential, profile).storageAccounts();
        String group = "gs-java", name = "gsjavastore01";
        groups.define(group).withRegion("eastus").create();
        try {
            var account = accounts.define(name).withRegion("eastus").withExistingResourceGroup(group)
                .withGeneralPurposeAccountKindV2().withSku(StorageAccountSkuType.STANDARD_LRS).create();
            var client = new BlobServiceClientBuilder().endpoint("https://" + name + ".blob.core.windows.net")
                .credential(new StorageSharedKeyCredential(name, account.getKeys().get(0).value())).buildClient();
            var blob = client.createBlobContainer("data").getBlobClient("invoice.txt");
            for (String value : new String[]{"initial", "updated", "recovered"}) {
                blob.upload(BinaryData.fromString(value), true);
                if (!value.equals(blob.downloadContent().toString())) throw new AssertionError("Blob mismatch");
                if (value.equals("updated")) {
                    blob.delete();
                    try {
                        blob.getProperties();
                        throw new AssertionError("Deleted blob still readable");
                    } catch (BlobStorageException e) {
                        if (e.getStatusCode() != 404) throw e;
                    }
                }
            }
        } finally {
            groups.deleteByName(group);
        }
        if (groups.contain(group)) throw new AssertionError("Group still present");
        System.out.println("rehearsal: completed");
    }
}
