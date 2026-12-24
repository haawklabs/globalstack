#!/bin/sh
set -eu
keytool -importcert -noprompt -file "$SSL_CERT_FILE" -keystore /tmp/gs.p12 -storepass changeit
java -XX:ActiveProcessorCount=2 -Djavax.net.ssl.trustStore=/tmp/gs.p12 -Djavax.net.ssl.trustStorePassword=changeit \
  -Dhttps.proxyHost=globalstack -Dhttps.proxyPort=4770 -cp '/work/lib/*' /fixtures/java/StorageCheck.java
