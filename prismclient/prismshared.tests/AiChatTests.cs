using System.IO.Pipes;
using System.Net;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using prismshared;

namespace prismshared.tests;

public class AiChatAccessPlannerTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 15, 18, 0, 0, TimeSpan.Zero);

    private static JsonElement Payload(string json) => JsonDocument.Parse(json).RootElement;

    private static AiChatAccessState FromServer(string standing, string? timedAccess, int timedMinutes, DateTimeOffset pcNow, long tick = 1_000)
    {
        var timed = timedAccess is null
            ? "null"
            : $$"""{"access":"{{timedAccess}}","expiresAt":"{{Now.AddMinutes(timedMinutes):O}}"}""";
        var state = AiChatAccessPlanner.FromServer(
            Payload($$"""{"standing":"{{standing}}","timed":{{timed}},"serverTime":"{{Now:O}}"}"""),
            pcNow,
            tick);
        Assert.NotNull(state);
        return state;
    }

    [Fact]
    public void ServerTimeCorrectsAPcClockThatIsOff()
    {
        // The PC's clock is two hours behind; the timed change still has 15 minutes, not 2h15m.
        var pcNow = Now.AddHours(-2);

        var state = FromServer("off", "on", 15, pcNow);

        Assert.NotNull(state.Timed);
        Assert.Equal(pcNow.AddMinutes(15), state.Timed.ExpiresAtUtc);
        Assert.Equal(TimeSpan.FromMinutes(15).TotalMilliseconds, state.Timed.RemainingMs);
        Assert.True(state.EffectiveOn);
    }

    [Fact]
    public void AnUnreadablePayloadIsRejected()
    {
        Assert.Null(AiChatAccessPlanner.FromServer(Payload("""{"standing":"maybe"}"""), Now, 0));
        Assert.Null(AiChatAccessPlanner.FromServer(Payload("""{"standing":"on","timed":{"access":"off"}}"""), Now, 0));
    }

    [Fact]
    public void SettingTheClockBackDoesNotAddTimeToATimedOn()
    {
        var state = FromServer("off", "on", 15, Now, tick: 0);

        // Ten real minutes pass, but the clock was set back an hour.
        var later = AiChatAccessPlanner.Tick(state, Now.AddMinutes(10).AddHours(-1), 10 * 60_000);
        Assert.Equal(TimeSpan.FromMinutes(5).TotalMilliseconds, later.Timed!.RemainingMs);

        var ended = AiChatAccessPlanner.Tick(later, Now.AddMinutes(15).AddHours(-1), 15 * 60_000);
        Assert.Null(ended.Timed);
        Assert.False(ended.EffectiveOn);
    }

    [Fact]
    public void SettingTheClockForwardDoesNotEndATimedOffEarly()
    {
        var state = FromServer("on", "off", 30, Now, tick: 0);

        // One real minute passes, but the clock jumped forward a day.
        var later = AiChatAccessPlanner.Tick(state, Now.AddDays(1), 60_000);

        Assert.NotNull(later.Timed);
        Assert.Equal(TimeSpan.FromMinutes(29).TotalMilliseconds, later.Timed.RemainingMs);
        Assert.False(later.EffectiveOn);

        var ended = AiChatAccessPlanner.Tick(later, Now.AddDays(1).AddMinutes(29), 30 * 60_000);
        Assert.Null(ended.Timed);
        Assert.True(ended.EffectiveOn);
    }

    [Fact]
    public void ARebootEndsATimedOnAtItsRealDeadline()
    {
        var state = FromServer("off", "on", 15, Now, tick: 50_000_000);

        // The PC restarts, so the monotonic clock starts again near zero. Twenty minutes have passed.
        var afterReboot = AiChatAccessPlanner.Tick(state, Now.AddMinutes(20), 5_000);

        Assert.Null(afterReboot.Timed);
        Assert.False(afterReboot.EffectiveOn);
    }

    [Fact]
    public void RemainingTimeNeverGrows()
    {
        var state = FromServer("on", "off", 30, Now, tick: 0);
        var later = AiChatAccessPlanner.Tick(state, Now.AddMinutes(10), 10 * 60_000);

        // The clock is then set back two hours.
        var setBack = AiChatAccessPlanner.Tick(later, Now.AddMinutes(11).AddHours(-2), 11 * 60_000);

        Assert.True(setBack.Timed!.RemainingMs <= later.Timed!.RemainingMs);
    }
}

public class AiChatServiceTests : IDisposable
{
    private readonly string root = Path.Combine(Path.GetTempPath(), "FamilyPrismAiChatTests", Guid.NewGuid().ToString("N"));
    private DateTimeOffset now = new(2026, 12, 15, 18, 0, 0, TimeSpan.Zero);
    private long tick;

    public void Dispose()
    {
        try
        {
            Directory.Delete(root, recursive: true);
        }
        catch
        {
        }
    }

    private string StatePath => Path.Combine(root, "ai-chat.json");

    private ChatMessageOutbox Outbox(int capacity = ChatMessageOutbox.DefaultCapacity) =>
        new(Path.Combine(root, "ChatOutbox"), capacity);

    private AiChatService Service(ChatMessageOutbox outbox) =>
        new(outbox, StatePath, () => now, () => tick);

    private void Apply(AiChatService service, string standing, string? timedAccess = null, int minutes = 0)
    {
        var timed = timedAccess is null
            ? "null"
            : $$"""{"access":"{{timedAccess}}","expiresAt":"{{now.AddMinutes(minutes):O}}"}""";
        service.ApplyServer(JsonDocument.Parse(
            $$"""{"standing":"{{standing}}","timed":{{timed}},"serverTime":"{{now:O}}"}""").RootElement);
    }

    private ChatMessageRecord Record(string text = "hello") => new(
        Guid.NewGuid().ToString("N"), "kid", "message", "codex", null, "thread-1", null, null, text, now);

    [Fact]
    public void NothingIsRecordedBeforeTheServerSendsAccess()
    {
        var outbox = Outbox();
        var service = Service(outbox);

        var (outcome, access) = service.TryRecord(Record());

        Assert.Equal(ChatRecordOutcome.Unknown, outcome);
        Assert.False(access.Known);
        Assert.Equal(0, outbox.Count);
    }

    [Fact]
    public void MessagesAreRecordedOnlyWhileAiChatIsOn()
    {
        var outbox = Outbox();
        var service = Service(outbox);

        Apply(service, "on");
        Assert.Equal(ChatRecordOutcome.Recorded, service.TryRecord(Record("first")).Outcome);

        Apply(service, "off");
        Assert.Equal(ChatRecordOutcome.Off, service.TryRecord(Record("second")).Outcome);

        Assert.Equal(["first"], outbox.Peek(10).Select(record => record.Text));
    }

    [Fact]
    public void ATimedOnEndsOnTimeAndAnnouncesIt()
    {
        var service = Service(Outbox());
        var announced = new List<AiChatAccessView>();
        Apply(service, "off", "on", 5);
        service.Changed += announced.Add;

        now = now.AddMinutes(4);
        tick += 4 * 60_000;
        service.Tick();
        Assert.Empty(announced);
        Assert.Equal(ChatRecordOutcome.Recorded, service.TryRecord(Record()).Outcome);

        now = now.AddMinutes(1);
        tick += 60_000;
        service.Tick();

        var change = Assert.Single(announced);
        Assert.False(change.On);
        Assert.Equal(ChatRecordOutcome.Off, service.TryRecord(Record()).Outcome);
    }

    [Fact]
    public void AFullOutboxStopsAiChatInsteadOfDroppingMessages()
    {
        var outbox = Outbox(capacity: 2);
        var service = Service(outbox);
        Apply(service, "on");

        Assert.Equal(ChatRecordOutcome.Recorded, service.TryRecord(Record()).Outcome);
        Assert.Equal(ChatRecordOutcome.Recorded, service.TryRecord(Record()).Outcome);
        Assert.Equal(ChatRecordOutcome.Full, service.TryRecord(Record()).Outcome);
        Assert.Equal(2, outbox.Count);
    }

    [Fact]
    public void AccessSurvivesAServiceRestart()
    {
        var outbox = Outbox();
        Apply(Service(outbox), "off", "on", 30);

        var restarted = Service(outbox);

        Assert.True(restarted.Current.Known);
        Assert.True(restarted.Current.On);
        Assert.False(restarted.Current.StandingOn);
    }
}

public class AiChatPipeSessionTests : IDisposable
{
    private readonly string root = Path.Combine(Path.GetTempPath(), "FamilyPrismAiChatPipeTests", Guid.NewGuid().ToString("N"));
    private readonly ChatMessageOutbox outbox;
    private readonly AiChatService service;

    public AiChatPipeSessionTests()
    {
        outbox = new ChatMessageOutbox(Path.Combine(root, "ChatOutbox"));
        service = new AiChatService(outbox, Path.Combine(root, "ai-chat.json"));
        service.ApplyServer(JsonDocument.Parse("""{"standing":"on","timed":null}""").RootElement);
    }

    public void Dispose()
    {
        try
        {
            Directory.Delete(root, recursive: true);
        }
        catch
        {
        }
    }

    private static JsonObject Parse(string line) => (JsonObject)JsonNode.Parse(line)!;

    private static string RecordRequest(object message) =>
        JsonSerializer.Serialize(new { id = 7, type = "record", message });

    [Fact]
    public void ARecordTakesTheWindowsUserFromTheConnection()
    {
        var session = new AiChatPipeSession(service, "kid");

        var response = Parse(session.HandleLine(RecordRequest(new
        {
            kind = "message",
            provider = "claudeAgent",
            threadId = "thread-1",
            text = "Help with my essay",
            windowsUser = "parent"
        })));

        Assert.Equal("recorded", (string?)response["type"]);
        Assert.Equal(7, (int?)response["id"]);
        var record = Assert.Single(outbox.Peek(10));
        Assert.Equal("kid", record.WindowsUser);
        Assert.Equal((string?)response["recordId"], record.RecordId);
    }

    [Fact]
    public void ARefusalSaysWhyAndCarriesTheCurrentAccess()
    {
        service.ApplyServer(JsonDocument.Parse("""{"standing":"off","timed":null}""").RootElement);
        var session = new AiChatPipeSession(service, "kid");

        var refused = Parse(session.HandleLine(RecordRequest(new
        {
            kind = "message",
            provider = "codex",
            threadId = "thread-1",
            text = "hi"
        })));
        var invalid = Parse(session.HandleLine(RecordRequest(new
        {
            kind = "reply",
            provider = "codex",
            threadId = "thread-1",
            text = "model output"
        })));

        Assert.Equal("off", (string?)refused["reason"]);
        Assert.False((bool?)refused["access"]?["on"]);
        Assert.Equal("invalid", (string?)invalid["reason"]);
        Assert.Equal(0, outbox.Count);
    }

    [Fact]
    public void OverlongTextIsCutAndMarkedRatherThanRefused()
    {
        var session = new AiChatPipeSession(service, "kid");

        session.HandleLine(RecordRequest(new
        {
            kind = "message",
            provider = "codex",
            threadId = "thread-1",
            text = new string('x', 250_000)
        }));

        var record = Assert.Single(outbox.Peek(10));
        Assert.Equal(AiChatPipeSession.MaxTextLength, record.Text.Length);
        Assert.EndsWith("longer than 100,000 characters.]", record.Text);
    }

    [Fact]
    public void BadRequestsGetAnErrorAndRecordNothing()
    {
        var session = new AiChatPipeSession(service, "kid");

        Assert.Equal("error", (string?)Parse(session.HandleLine("not json"))["type"]);
        Assert.Equal("error", (string?)Parse(session.HandleLine("""{"id":"a","type":"delete-everything"}"""))["type"]);
        Assert.Equal(0, outbox.Count);
    }
}

public class AiChatPipeCallerTests
{
    [Fact]
    public async Task IdentifyingTheCallerLeavesTheConnectionRunningAsTheService()
    {
        var name = $"FamilyPrismTests-{Guid.NewGuid():N}";
        await using var server = new NamedPipeServerStream(
            name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        await using var client = new NamedPipeClientStream(
            ".", name, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Impersonation);
        var connecting = server.WaitForConnectionAsync();
        await client.ConnectAsync(5000);
        await connecting;
        var buffer = new byte[16];

        // A pipe write waits for the other end to read, so each read starts before its write.
        async Task SendAsync(byte[] line)
        {
            var reading = server.ReadAsync(buffer).AsTask();
            await client.WriteAsync(line);
            await reading;
        }

        // Windows only lets the server impersonate after it has read from the pipe.
        await SendAsync("hello\n"u8.ToArray());

        var caller = AiChatPipeServer.IdentifyCaller(server);

        // The Service handles the connection's later requests after awaits like these. They must run
        // as the Service (SYSTEM), not as the caller, or writing to the SYSTEM-only outbox fails.
        await SendAsync("record\n"u8.ToArray());
        Assert.Null(WindowsIdentity.GetCurrent(ifImpersonating: true));
        Assert.Equal(WindowsUserName.FromIdentityName(WindowsIdentity.GetCurrent().Name), caller);
    }
}

public class PipeLineReaderTests
{
    /// <summary>Returns at most a few bytes per read, like a pipe delivering a message in pieces.</summary>
    private sealed class TrickleStream(byte[] data, int chunk) : MemoryStream(data)
    {
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            base.ReadAsync(buffer[..Math.Min(chunk, buffer.Length)], cancellationToken);
    }

    [Fact]
    public async Task LinesArriveWholeWhateverTheReadSizes()
    {
        var bytes = Encoding.UTF8.GetBytes("{\"a\":\"héllo\"}\r\n{\"b\":2}\n{\"c\":3}");
        var reader = new PipeLineReader(new TrickleStream(bytes, 3), 1024);

        Assert.Equal("{\"a\":\"héllo\"}", await reader.ReadLineAsync(CancellationToken.None));
        Assert.Equal("{\"b\":2}", await reader.ReadLineAsync(CancellationToken.None));
        Assert.Equal("{\"c\":3}", await reader.ReadLineAsync(CancellationToken.None));
        Assert.Null(await reader.ReadLineAsync(CancellationToken.None));
    }

    [Fact]
    public async Task AnOverlongLineIsRefused()
    {
        var reader = new PipeLineReader(new MemoryStream(new byte[100_000]), 1024);

        await Assert.ThrowsAsync<InvalidDataException>(() => reader.ReadLineAsync(CancellationToken.None));
    }
}

public class ChatMessageUploaderTests : IDisposable
{
    private readonly string root = Path.Combine(Path.GetTempPath(), "FamilyPrismChatUploadTests", Guid.NewGuid().ToString("N"));

    public void Dispose()
    {
        try
        {
            Directory.Delete(root, recursive: true);
        }
        catch
        {
        }
    }

    private sealed class RecordingHandler : HttpMessageHandler
    {
        public List<int> BatchSizes { get; } = [];

        public HttpStatusCode StatusCode { get; set; } = HttpStatusCode.NoContent;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(cancellationToken))!;
            BatchSizes.Add(body["messages"]!.AsArray().Count);
            return new HttpResponseMessage(StatusCode) { Content = new StringContent("{}") };
        }
    }

    private static PrismConfiguration Configuration() =>
        new("https://familyprism.example.test/", "client-1", "Den PC", "pc_secret", "/ws");

    private ChatMessageOutbox FilledOutbox(int count)
    {
        var outbox = new ChatMessageOutbox(Path.Combine(root, "ChatOutbox"));
        var start = new DateTimeOffset(2026, 12, 15, 18, 0, 0, TimeSpan.Zero);
        for (var i = 0; i < count; i++)
        {
            outbox.TryAdd(new ChatMessageRecord(
                $"r{i:D4}", "kid", "message", "codex", null, "thread-1", null, null, $"message {i}", start.AddSeconds(i)));
        }

        return outbox;
    }

    [Fact]
    public async Task EverythingWaitingIsUploadedInBatchesAndThenRemoved()
    {
        var outbox = FilledOutbox(ChatMessageUploader.BatchSize + 5);
        var handler = new RecordingHandler();

        var uploaded = await ChatMessageUploader.UploadPendingAsync(
            outbox, new PrismApiClient(new HttpClient(handler)), () => true, Configuration, null, CancellationToken.None);

        Assert.Equal(ChatMessageUploader.BatchSize + 5, uploaded);
        Assert.Equal([ChatMessageUploader.BatchSize, 5], handler.BatchSizes);
        Assert.Equal(0, outbox.Count);
    }

    [Fact]
    public async Task AFailedUploadKeepsTheMessagesForTheNextTry()
    {
        var outbox = FilledOutbox(3);
        var handler = new RecordingHandler { StatusCode = HttpStatusCode.InternalServerError };

        await Assert.ThrowsAnyAsync<Exception>(() => ChatMessageUploader.UploadPendingAsync(
            outbox, new PrismApiClient(new HttpClient(handler)), () => true, Configuration, null, CancellationToken.None));

        Assert.Equal(3, outbox.Count);
        Assert.Equal(["message 0", "message 1", "message 2"], outbox.Peek(10).Select(record => record.Text));
    }

    [Fact]
    public void ARecordThatIsLockedForAMomentIsKeptAndDoesNotHoldUpTheRest()
    {
        var outbox = FilledOutbox(2);
        var first = Directory.GetFiles(Path.Combine(root, "ChatOutbox"), "*.json").Order(StringComparer.Ordinal).First();

        // Sharing only delete is the case that used to lose the record: unreadable, but deletable.
        using (new FileStream(first, FileMode.Open, FileAccess.Read, FileShare.Delete))
        {
            Assert.Equal(["message 1"], outbox.Peek(10).Select(record => record.Text));
        }

        Assert.Equal(["message 0", "message 1"], outbox.Peek(10).Select(record => record.Text));
    }
}
