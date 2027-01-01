package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"runtime/debug"
	"time"

	"github.com/Azure/azure-sdk-for-go/sdk/azcore"
	"github.com/Azure/azure-sdk-for-go/sdk/azcore/to"
	"github.com/Azure/azure-sdk-for-go/sdk/azidentity"
	"github.com/Azure/azure-sdk-for-go/sdk/resourcemanager/resources/armresources"
	"github.com/Azure/azure-sdk-for-go/sdk/resourcemanager/storage/armstorage"
	"github.com/Azure/azure-sdk-for-go/sdk/storage/azblob"
)

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}
func missing(err error) {
	var e *azcore.ResponseError
	if !errors.As(err, &e) || e.StatusCode != 404 {
		panic(fmt.Sprintf("expected 404, got %v", err))
	}
}
func main() {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		panic("Go build information is missing")
	}
	for _, dep := range info.Deps {
		switch path.Base(dep.Path) {
		case "azcore", "azidentity", "armresources", "armstorage", "azblob":
			if dep.Replace != nil {
				panic("replaced module " + dep.Path)
			}
			fmt.Println("version:", path.Base(dep.Path), dep.Version)
		}
	}
	if os.Getenv("HTTPS_PROXY") != "http://globalstack:4770" {
		panic("run in the isolated test network")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	sub := os.Getenv("AZURE_SUBSCRIPTION_ID")
	const group = "gs-go"
	const account = "gsgostore01"
	cred := must(azidentity.NewEnvironmentCredential(nil))
	groups := must(armresources.NewResourceGroupsClient(sub, cred, nil))
	accounts := must(armstorage.NewAccountsClient(sub, cred, nil))
	must(groups.CreateOrUpdate(ctx, group, armresources.ResourceGroup{Location: to.Ptr("eastus")}, nil))
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), time.Minute)
		defer stop()
		must(must(groups.BeginDelete(cleanup, group, nil)).PollUntilDone(cleanup, nil))
		_, err := groups.Get(cleanup, group, nil)
		missing(err)
		fmt.Println("rehearsal: completed")
	}()
	create := must(accounts.BeginCreate(ctx, group, account, armstorage.AccountCreateParameters{Location: to.Ptr("eastus"), Kind: to.Ptr(armstorage.KindStorageV2), SKU: &armstorage.SKU{Name: to.Ptr(armstorage.SKUNameStandardLRS)}}, nil))
	must(create.PollUntilDone(ctx, nil))
	keys := must(accounts.ListKeys(ctx, group, account, nil))
	key := must(azblob.NewSharedKeyCredential(account, *keys.Keys[0].Value))
	client := must(azblob.NewClientWithSharedKeyCredential("https://"+account+".blob.core.windows.net", key, nil))
	must(client.CreateContainer(ctx, "data", nil))
	roundTrip := func(text string) {
		must(client.UploadBuffer(ctx, "data", "invoice.txt", []byte(text), nil))
		response := must(client.DownloadStream(ctx, "data", "invoice.txt", nil))
		defer response.Body.Close()
		if !bytes.Equal(must(io.ReadAll(response.Body)), []byte(text)) {
			panic("unexpected blob content")
		}
	}
	roundTrip("original")
	roundTrip("updated")
	must(client.DeleteBlob(ctx, "data", "invoice.txt", nil))
	_, err := client.DownloadStream(ctx, "data", "invoice.txt", nil)
	missing(err)
	roundTrip("recovered")
	fmt.Println("Blob lifecycle passed")
}
