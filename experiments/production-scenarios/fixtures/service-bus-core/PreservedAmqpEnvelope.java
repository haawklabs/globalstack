import java.util.Arrays;
import java.util.HashMap;
import java.util.Map;
import org.apache.activemq.artemis.api.core.Message;
import org.apache.activemq.artemis.api.core.SimpleString;
import org.apache.activemq.artemis.api.core.client.ClientMessage;
import org.apache.activemq.artemis.protocol.amqp.converter.CoreAmqpConverter;
import org.apache.qpid.proton.amqp.messaging.ApplicationProperties;
import org.apache.qpid.proton.message.impl.MessageImpl;

/** Small-message conversion pinned to the qualified broker implementation. */
public final class PreservedAmqpEnvelope {
  public static byte[] encode(ClientMessage received, String destination,
      String deadLetterReason, String deadLetterDescription) throws Exception {
    if (received.isLargeMessage() || received.getType() == Message.EMBEDDED_TYPE
        || received.getType() == Message.LARGE_EMBEDDED_TYPE || received.getBodySize() > 262144) {
      throw new IllegalStateException("Unsupported large or embedded message form");
    }
    boolean originalDeliveryProperty = received.getPropertyNames().contains(SimpleString.of("JMSXDeliveryCount"));
    MessageImpl converted = CoreAmqpConverter.fromCore(received.copy().toCore(), null).getProtonMessage();
    Map<String, Object> application = converted.getApplicationProperties() == null
        ? new HashMap<>() : new HashMap<>(converted.getApplicationProperties().getValue());
    if (!originalDeliveryProperty && application.containsKey("JMSXDeliveryCount")
        && application.get("JMSXDeliveryCount") == null) application.remove("JMSXDeliveryCount");
    if (deadLetterReason != null) {
      application.put("DeadLetterReason", deadLetterReason);
      application.put("DeadLetterErrorDescription", deadLetterDescription);
      // Dead-letter retention does not continue the source message TTL.
      if (converted.getProperties() != null) converted.getProperties().setAbsoluteExpiryTime(null);
      if (converted.getHeader() != null) converted.getHeader().setTtl(null);
    }
    converted.setApplicationProperties(new ApplicationProperties(application));
    converted.setAddress(destination);
    byte[] buffer = new byte[524288];
    int length = converted.encode(buffer, 0, buffer.length);
    return Arrays.copyOf(buffer, length);
  }
}
