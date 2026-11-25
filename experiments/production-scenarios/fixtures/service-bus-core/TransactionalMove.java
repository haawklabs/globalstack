import java.util.Arrays;
import java.util.Map;
import org.apache.qpid.proton.message.impl.MessageImpl;
import org.apache.activemq.artemis.protocol.amqp.broker.AMQPStandardMessage;
import org.apache.activemq.artemis.protocol.amqp.converter.CoreAmqpConverter;
import org.apache.activemq.artemis.spi.core.protocol.EmbedMessageUtil;
import org.apache.activemq.artemis.api.core.Message;
import org.apache.activemq.artemis.api.core.SimpleString;
import org.apache.activemq.artemis.api.core.client.ActiveMQClient;
import org.apache.activemq.artemis.api.core.client.ClientConsumer;
import org.apache.activemq.artemis.api.core.client.ClientMessage;
import org.apache.activemq.artemis.api.core.client.ClientProducer;
import org.apache.activemq.artemis.api.core.client.ClientSession;
import org.apache.activemq.artemis.api.core.client.ClientSessionFactory;
import org.apache.activemq.artemis.api.core.client.ServerLocator;

/** Standalone backend qualification. No frontend lock or Azure parity claim. */
public final class TransactionalMove {
  private static void counts(ClientSession session) throws Exception {
    ClientSession.QueueQuery source = session.queueQuery(SimpleString.of("qualify"));
    ClientSession.QueueQuery target = session.queueQuery(SimpleString.of("qualify-dlq"));
    if (!source.isExists() || !target.isExists() || !source.isDurable() || !target.isDurable()) {
      throw new IllegalStateException("Owned durable queues are required");
    }
    System.out.println("{\"sourceCount\":" + source.getMessageCount()
        + ",\"targetCount\":" + target.getMessageCount() + "}");
  }

  public static void main(String[] args) throws Exception {
    if (args.length != 2 || !args[0].matches("[0-9.]+")
        || !args[1].matches("counts|commit|rollback|disconnect")) {
      throw new IllegalArgumentException("A broker IP and qualification operation are required");
    }
    String operation = args[1];
    try (ServerLocator locator = ActiveMQClient.createServerLocator("tcp://" + args[0] + ":61616")) {
      locator.setConsumerWindowSize(0).setCallTimeout(10000)
          .setBlockOnAcknowledge(true).setBlockOnDurableSend(true);
      try (ClientSessionFactory factory = locator.createSessionFactory();
           ClientSession session = factory.createSession(System.getenv("ARTEMIS_USER"),
               System.getenv("ARTEMIS_PASSWORD"), false, false, false, false, 0)) {
        if (operation.equals("counts")) { counts(session); return; }
        try (ClientConsumer consumer = session.createConsumer("qualify");
             ClientProducer producer = session.createProducer("qualify-dlq")) {
          session.start();
          ClientMessage received = consumer.receive(10000);
          if (received == null) throw new IllegalStateException("Owned source queue is empty");
          if (received.isLargeMessage() || received.getType() == Message.EMBEDDED_TYPE
              || received.getType() == Message.LARGE_EMBEDDED_TYPE || received.getBodySize() > 262144) {
            throw new IllegalStateException("Large and embedded conversion forms are unsupported");
          }
          boolean originalDeliveryProperty = received.getPropertyNames()
              .contains(SimpleString.of("JMSXDeliveryCount"));
          MessageImpl converted = CoreAmqpConverter.fromCore(received.copy().toCore(), null).getProtonMessage();
          Map<String, Object> application = converted.getApplicationProperties() == null
              ? null : converted.getApplicationProperties().getValue();
          boolean removedSynthetic = application != null && !originalDeliveryProperty
              && application.containsKey("JMSXDeliveryCount") && application.get("JMSXDeliveryCount") == null;
          if (removedSynthetic) application.remove("JMSXDeliveryCount");
          converted.setAddress("qualify-dlq");
          // Build fresh encoded bytes. Editing a decoded Proton object must
          // not depend on invalidating the broker's cached representation.
          byte[] bytes = new byte[524288];
          int length = converted.encode(bytes, 0, bytes.length);
          AMQPStandardMessage preserved = new AMQPStandardMessage(0, Arrays.copyOf(bytes, length), null);
          preserved.setAddress("qualify-dlq");
          Message copy = EmbedMessageUtil.embedAsCoreMessage(preserved);
          System.out.println("{\"originalDeliveryProperty\":" + originalDeliveryProperty
              + ",\"removedSynthesizedNullDeliveryProperty\":" + removedSynthetic + "}");
          producer.send(copy);
          received.individualAcknowledge();
          // A server round trip confirms the transaction reached the broker
          // before the deliberate disconnect. It does not commit that work.
          session.queueQuery(SimpleString.of("qualify"));
          if (operation.equals("disconnect")) {
            System.out.println("{\"disconnectBeforeCommit\":true}");
            System.out.flush();
            Runtime.getRuntime().halt(0);
          }
          if (operation.equals("rollback")) {
            session.rollback();
            System.out.println("{\"rollbackConfirmed\":true}");
          } else {
            System.out.println("{\"commitSubmitted\":true}");
            System.out.flush();
            // An exception after submission is indeterminate. The caller must
            // inspect broker state and must never automatically resend.
            session.commit();
            System.out.println("{\"commitConfirmed\":true}");
          }
        }
      }
    }
  }
}
