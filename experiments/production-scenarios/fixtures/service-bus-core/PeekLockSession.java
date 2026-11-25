import java.io.InputStreamReader;
import java.io.StringReader;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import org.apache.activemq.artemis.api.core.ActiveMQException;
import org.apache.activemq.artemis.api.core.ActiveMQExceptionType;
import org.apache.activemq.artemis.api.core.Message;
import org.apache.activemq.artemis.api.core.SimpleString;
import org.apache.activemq.artemis.api.core.client.ActiveMQClient;
import org.apache.activemq.artemis.api.core.client.ClientConsumer;
import org.apache.activemq.artemis.api.core.client.ClientMessage;
import org.apache.activemq.artemis.api.core.client.ClientProducer;
import org.apache.activemq.artemis.api.core.client.ClientSession;
import org.apache.activemq.artemis.api.core.client.ClientSessionFactory;
import org.apache.activemq.artemis.api.core.client.ServerLocator;
import org.apache.activemq.artemis.json.JsonObject;
import org.apache.activemq.artemis.json.JsonObjectBuilder;
import org.apache.activemq.artemis.protocol.amqp.broker.AMQPStandardMessage;
import org.apache.activemq.artemis.spi.core.protocol.EmbedMessageUtil;
import org.apache.activemq.artemis.utils.JsonLoader;

/** One bounded operator-owned broker transaction per live delivery handle. */
public final class PeekLockSession {
  private static void output(JsonObjectBuilder value) {
    System.out.println(value.build().toString()); System.out.flush();
  }

  private static final class LockExpired extends Exception { }
  @FunctionalInterface private interface BrokerOperation { void run() throws Exception; }

  private static void requireLease(long expiresAt) throws LockExpired {
    if (System.nanoTime() >= expiresAt) throw new LockExpired();
  }

  private static void guarded(long expiresAt, ClientSessionFactory factory,
      ScheduledExecutorService timer, BrokerOperation operation) throws Exception {
    requireLease(expiresAt);
    var cancellation = timer.schedule(() -> factory.getConnection().fail(
        new ActiveMQException(ActiveMQExceptionType.CONNECTION_TIMEDOUT, "Delivery lock expired during broker operation")),
        Math.max(0, expiresAt - System.nanoTime()), TimeUnit.NANOSECONDS);
    try {
      requireLease(expiresAt); operation.run(); requireLease(expiresAt);
    } catch (Exception error) {
      if (System.nanoTime() >= expiresAt) throw new LockExpired();
      throw error;
    } finally { cancellation.cancel(false); }
  }

  private static ArrayBlockingQueue<String> commands() {
    ArrayBlockingQueue<String> queue = new ArrayBlockingQueue<>(1);
    Thread reader = new Thread(() -> {
      try {
        InputStreamReader input = new InputStreamReader(System.in, StandardCharsets.UTF_8);
        StringBuilder line = new StringBuilder();
        for (int value; (value = input.read()) != -1;) {
          if (value == '\n') { queue.put(line.toString()); return; }
          if (line.length() >= 8192) { queue.put("invalid"); return; }
          line.append((char) value);
        }
        queue.put("eof");
      } catch (Exception error) { queue.offer("eof"); }
    }, "bounded-settlement-input");
    reader.setDaemon(true); reader.start(); return queue;
  }

  public static void main(String[] args) throws Exception {
    if ((args.length != 4 && args.length != 5) ||
        (args.length == 5 && !args[4].equals("--await-receive")) || !args[0].matches("[0-9.]+")
        || !args[1].matches("[a-zA-Z0-9][a-zA-Z0-9._-]{0,259}")
        || !args[2].equals(args[1] + "-dlq")) throw new IllegalArgumentException("Owned source and destination required");
    long lockMs = Long.parseLong(args[3]);
    if (lockMs < 1000 || lockMs > 60000) throw new IllegalArgumentException("Invalid lock duration");
    try (ServerLocator locator = ActiveMQClient.createServerLocator("tcp://" + args[0] + ":61616")) {
      locator.setConsumerWindowSize(0).setCallTimeout(10000).setReconnectAttempts(0)
          .setInitialConnectAttempts(1).setBlockOnAcknowledge(true).setBlockOnDurableSend(true);
      try (ClientSessionFactory factory = locator.createSessionFactory();
           ClientSession session = factory.createSession(System.getenv("ARTEMIS_USER"),
               System.getenv("ARTEMIS_PASSWORD"), false, false, false, false, 0);
           ClientConsumer consumer = session.createConsumer(args[1])) {
        session.start();
        if (args.length == 5) {
          output(JsonLoader.createObjectBuilder().add("ready", true));
          String start = commands().poll(300000, TimeUnit.MILLISECONDS);
          if (start == null || start.equals("eof")) return;
          if (!start.equals("receive")) throw new IllegalArgumentException("Receive command required");
        }
        ClientMessage received = consumer.receive(1000);
        if (received == null) { output(JsonLoader.createObjectBuilder().add("empty", true)); return; }
        // Keep the acknowledgement inside the uncommitted transaction. The broker
        // can then recover a delivered message after rollback or process loss.
        received.individualAcknowledge();
        long expiresAt = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(lockMs);
        long lockedUntil = System.currentTimeMillis() + lockMs;
        byte[] encoded = PreservedAmqpEnvelope.encode(received, args[1], null, null);
        output(JsonLoader.createObjectBuilder().add("received", true)
            .add("brokerMessageId", Long.toString(received.getMessageID()))
            .add("deliveryCount", received.getDeliveryCount()).add("lockedUntil", lockedUntil)
            .add("encodedAmqp", Base64.getEncoder().encodeToString(encoded)));
        String line = commands().poll(Math.max(0, expiresAt - System.nanoTime()), TimeUnit.NANOSECONDS);
        if (line == null || System.nanoTime() >= expiresAt) {
          session.rollback(true); output(JsonLoader.createObjectBuilder().add("expired", true).add("rollbackConfirmed", true)); return;
        }
        if (line.equals("eof")) {
          session.rollback(true); output(JsonLoader.createObjectBuilder().add("disconnected", true).add("rollbackConfirmed", true)); return;
        }
        ScheduledExecutorService timer = Executors.newSingleThreadScheduledExecutor(task -> {
          Thread thread = new Thread(task, "delivery-call-deadline"); thread.setDaemon(true); return thread;
        });
        boolean commitSubmitted = false;
        try {
        JsonObject command = JsonLoader.readObject(new StringReader(line));
        String operation = command.getString("operation");
        if (operation.equals("abandon")) {
          guarded(expiresAt, factory, timer, () -> session.rollback(true)); output(JsonLoader.createObjectBuilder().add("abandoned", true).add("rollbackConfirmed", true)); return;
        }
        if (!operation.equals("complete") && !operation.equals("deadLetter")) throw new IllegalArgumentException("Unsupported settlement");
        if (operation.equals("deadLetter")) {
          String reason = command.getString("reason"), description = command.getString("description");
          if (reason.isEmpty() || reason.length() > 1024 || description.length() > 4096) throw new IllegalArgumentException("Invalid dead-letter metadata");
          byte[] envelope = PreservedAmqpEnvelope.encode(received, args[2], reason, description);
          AMQPStandardMessage preserved = new AMQPStandardMessage(0, envelope, null);
          preserved.setAddress(args[2]);
          Message copy = EmbedMessageUtil.embedAsCoreMessage(preserved);
          requireLease(expiresAt);
          try (ClientProducer producer = session.createProducer(args[2])) {
            guarded(expiresAt, factory, timer, () -> producer.send(copy));
          }
        }
        requireLease(expiresAt);
        output(JsonLoader.createObjectBuilder().add("settlementSubmitted", true).add("operation", operation));
        commitSubmitted = true;
        // A lost or late response after submission remains indeterminate.
        guarded(expiresAt, factory, timer, () -> session.commit());
        output(JsonLoader.createObjectBuilder().add("commitConfirmed", true).add("operation", operation));
        } catch (LockExpired error) {
          if (commitSubmitted) {
            output(JsonLoader.createObjectBuilder().add("commitIndeterminate", true)); throw error;
          }
          boolean rolledBack = false;
          try { session.rollback(true); rolledBack = true; } catch (Exception cleanupError) { /* Disconnect recovery is checked independently. */ }
          output(JsonLoader.createObjectBuilder().add("expired", true).add("rollbackConfirmed", rolledBack));
        } finally { timer.shutdownNow(); }
      }
    }
  }
}
