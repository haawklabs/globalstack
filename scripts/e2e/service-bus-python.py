"""Exercise the local TLS session gateway with azure-servicebus 7.15.0."""
import os
import socket
import time
from unittest.mock import patch

from azure.core.credentials import AccessToken
from azure.servicebus import ServiceBusClient, ServiceBusMessage

host = os.environ["PROBE_HOST"]
port = int(os.environ["PROBE_PORT"])
resolve = socket.getaddrinfo


def loopback(name, service, *args, **kwargs):
    if name != host:
        raise OSError("Unexpected Service Bus destination")
    return resolve("127.0.0.1", port, *args, **kwargs)


class Credential:
    def get_token(self, *scopes, **kwargs):
        return AccessToken(os.environ["PROBE_TOKEN"], int(time.time()) + 300)


# Preserve the namespace, TLS hostname check and token audience on the wire.
with patch.object(socket, "getaddrinfo", loopback), ServiceBusClient(
    host, Credential(), connection_verify=os.environ["PROBE_CA"], retry_total=0
) as client:
    with client.get_queue_sender("tickets") as sender:
        sender.send_messages(ServiceBusMessage("hello", session_id="python", message_id="py1"), timeout=8)
    with client.get_queue_receiver("tickets", session_id="python", max_wait_time=5) as receiver:
        messages = receiver.receive_messages(max_message_count=1, max_wait_time=5)
        if len(messages) != 1 or messages[0].message_id != "py1" or str(messages[0]) != "hello":
            raise ValueError("Unexpected Python session delivery")
        receiver.complete_message(messages[0])

    with client.get_queue_sender("tickets") as sender:
        sender.send_messages(ServiceBusMessage(b"handoff", session_id="bridge", message_id="py2"), timeout=8)
