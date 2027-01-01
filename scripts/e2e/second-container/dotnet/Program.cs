using Azure;
using Azure.Identity;
using Azure.ResourceManager;
using Azure.ResourceManager.Resources;
using Azure.ResourceManager.Storage;
using Azure.ResourceManager.Storage.Models;
using Azure.Storage;
using Azure.Storage.Blobs;

// By name: Azure.Identity forwards its types to Azure.Core.
foreach (var package in new[] { "Azure.Core", "Azure.Identity", "Azure.ResourceManager.Storage", "Azure.Storage.Blobs" })
{
    var assembly = System.Reflection.Assembly.Load(package);
    var info = (System.Reflection.AssemblyInformationalVersionAttribute)assembly.GetCustomAttributes(
        typeof(System.Reflection.AssemblyInformationalVersionAttribute), false).Single();
    Console.WriteLine($"version: {assembly.GetName().Name} {info.InformationalVersion.Split('+')[0]}");
}
const string sub = "00000000-0000-0000-0000-000000000000";
const string name = "gsdotnetstore01";
if (Environment.GetEnvironmentVariable("HTTPS_PROXY") != "http://globalstack:4770")
    throw new InvalidOperationException("Run inside the isolated test network.");
var arm = new ArmClient(new EnvironmentCredential(), sub);
var groups = arm.GetSubscriptionResource(SubscriptionResource.CreateResourceIdentifier(sub)).GetResourceGroups();
var group = (await groups.CreateOrUpdateAsync(WaitUntil.Completed, "gs-dotnet", new ResourceGroupData("eastus"))).Value;
try
{
    var parameters = new StorageAccountCreateOrUpdateContent(
        new StorageSku(StorageSkuName.StandardLrs), StorageKind.StorageV2, "eastus");
    var account = (await group.GetStorageAccounts().CreateOrUpdateAsync(WaitUntil.Completed, name, parameters)).Value;
    var key = account.GetKeys().First().Value;
    var service = new BlobServiceClient(new Uri($"https://{name}.blob.core.windows.net"), new StorageSharedKeyCredential(name, key));
    var container = (await service.CreateBlobContainerAsync("data")).Value;
    var blob = container.GetBlobClient("invoice.txt");
    async Task RoundTrip(string text)
    {
        await blob.UploadAsync(BinaryData.FromString(text), overwrite: true);
        if ((await blob.DownloadContentAsync()).Value.Content.ToString() != text)
            throw new InvalidDataException("Unexpected blob content");
    }
    await RoundTrip("original");
    await RoundTrip("changed");
    await blob.DeleteAsync();
    try
    {
        await blob.GetPropertiesAsync();
        throw new InvalidDataException("Deleted blob was readable");
    }
    catch (RequestFailedException e) when (e.Status == 404) {}
    await RoundTrip("recovered");
}
finally
{
    await group.DeleteAsync(WaitUntil.Completed);
}
if (await groups.ExistsAsync("gs-dotnet")) throw new InvalidDataException("Group remains");
Console.WriteLine("Storage lifecycle and cleanup passed");
Console.WriteLine("rehearsal: completed");
