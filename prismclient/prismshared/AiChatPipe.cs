using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace prismshared;

/// <summary>
/// One PrismCode connection to the Service (ADR 0009). The protocol is one JSON object per line.
/// PrismCode sends <c>hello</c>, <c>get-access</c>, and <c>record</c> requests with an <c>id</c>;
/// the Service answers each with the same id and also pushes <c>access</c> whenever AI chat
/// access changes. The Windows user comes from the pipe connection, never from PrismCode.
/// </summary>
internal sealed class AiChatPipeSession(
    AiChatService service,
    string windowsUser,
    Func<DateTimeOffset>? utcNow = null)
{
    public const int ProtocolVersion = 1;

    /// <summary>Matches the server's limit; longer text is cut and marked.</summary>
    public const int MaxTextLength = 100_000;

    private const string CutMarker = "\n[FamilyPrism cut this message here; it was longer than 100,000 characters.]";

    private static readonly HashSet<string> Kinds = ["message", "steer", "answer"];

    private readonly Func<DateTimeOffset> utcNow = utcNow ?? (() => DateTimeOffset.UtcNow);

    public string HandleLine(string line)
    {
        JsonObject request;
        try
        {
            request = JsonNode.Parse(line) as JsonObject ?? throw new JsonException("Not an object.");
        }
        catch (JsonException)
        {
            return Serialize(new JsonObject { ["type"] = "error", ["message"] = "Invalid JSON." });
        }

        var id = request["id"]?.DeepClone();
        var type = request["type"]?.GetValueKind() == JsonValueKind.String
            ? request["type"]!.GetValue<string>()
            : null;

        var response = type switch
        {
            "hello" => new JsonObject
            {
                ["type"] = "hello",
                ["protocol"] = ProtocolVersion,
                ["windowsUser"] = windowsUser,
                ["access"] = AccessJson(service.Current)
            },
            "get-access" => new JsonObject { ["type"] = "access", ["access"] = AccessJson(service.Current) },
            "record" => Record(request["message"] as JsonObject),
            _ => new JsonObject { ["type"] = "error", ["message"] = $"Unknown request type '{type ?? "(none)"}'." }
        };

        if (id is not null)
        {
            response["id"] = id;
        }

        return Serialize(response);
    }

    public static string AccessPush(AiChatAccessView view) =>
        Serialize(new JsonObject { ["type"] = "access", ["access"] = AccessJson(view) });

    private JsonObject Record(JsonObject? message)
    {
        var kind = ReadString(message, "kind");
        var provider = ReadString(message, "provider");
        var threadId = ReadString(message, "threadId");
        var text = ReadString(message, "text");
        if (kind is null || !Kinds.Contains(kind) || string.IsNullOrWhiteSpace(provider)
            || string.IsNullOrWhiteSpace(threadId) || text is null)
        {
            return Refused("invalid", service.Current);
        }

        if (text.Length > MaxTextLength)
        {
            text = text[..(MaxTextLength - CutMarker.Length)] + CutMarker;
        }

        var record = new ChatMessageRecord(
            Guid.NewGuid().ToString("N"),
            windowsUser,
            kind,
            Cap(provider, 100)!,
            Cap(ReadString(message, "model"), 255),
            Cap(threadId, 255)!,
            Cap(ReadString(message, "threadTitle"), 1000),
            Cap(ReadString(message, "projectName"), 1000),
            text,
            utcNow());

        var (outcome, access) = service.TryRecord(record);
        return outcome switch
        {
            ChatRecordOutcome.Recorded => new JsonObject { ["type"] = "recorded", ["recordId"] = record.RecordId },
            ChatRecordOutcome.Off => Refused("off", access),
            ChatRecordOutcome.Unknown => Refused("unknown", access),
            ChatRecordOutcome.Full => Refused("full", access),
            _ => Refused("failed", access)
        };
    }

    private static JsonObject Refused(string reason, AiChatAccessView access) => new()
    {
        ["type"] = "refused",
        ["reason"] = reason,
        ["access"] = AccessJson(access)
    };

    private static JsonObject AccessJson(AiChatAccessView view) => new()
    {
        ["known"] = view.Known,
        ["on"] = view.On,
        ["standingOn"] = view.StandingOn,
        ["changesAt"] = view.ChangesAtUtc?.ToString("O")
    };

    private static string? ReadString(JsonObject? source, string name) =>
        source?[name] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static string? Cap(string? value, int max) =>
        value is null ? null : value.Length <= max ? value : value[..max];

    private static string Serialize(JsonObject value) => value.ToJsonString();
}

/// <summary>Listens on the AI chat pipe and runs a session per PrismCode connection.</summary>
internal sealed class AiChatPipeServer(
    AiChatService service,
    Action<string>? logInformation,
    Action<string, Exception?>? logError)
{
    public const string PipeName = "FamilyPrism.AiChat";

    /// <summary>A request bigger than this closes the connection; 100,000 characters of JSON fit easily.</summary>
    private const int MaxLineBytes = 1024 * 1024;

    private const int MaxInstances = 16;

    public async Task RunAsync(CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            NamedPipeServerStream pipe;
            try
            {
                pipe = CreatePipe();
            }
            catch (IOException ex)
            {
                // Every instance is busy, or another process holds the name.
                logError?.Invoke("The AI chat pipe could not be opened. Retrying shortly.", ex);
                await Task.Delay(TimeSpan.FromSeconds(5), cancellationToken);
                continue;
            }

            try
            {
                await pipe.WaitForConnectionAsync(cancellationToken);
            }
            catch
            {
                await pipe.DisposeAsync();
                throw;
            }

            _ = HandleConnectionAsync(pipe, cancellationToken);
        }
    }

    private static NamedPipeServerStream CreatePipe()
    {
        if (!PrismBuildMode.UsesMachineScope)
        {
            return new NamedPipeServerStream(
                PipeName,
                PipeDirection.InOut,
                MaxInstances,
                PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous);
        }

        var security = new PipeSecurity();
        security.AddAccessRule(new PipeAccessRule(
            new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
            PipeAccessRights.FullControl,
            AccessControlType.Allow));
        security.AddAccessRule(new PipeAccessRule(
            new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
            PipeAccessRights.FullControl,
            AccessControlType.Allow));
        // PrismCode runs as the signed-in user. Opening a pipe for writing needs the whole generic
        // write mapping, so ReadWrite rather than a narrower set.
        security.AddAccessRule(new PipeAccessRule(
            new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null),
            PipeAccessRights.ReadWrite,
            AccessControlType.Allow));

        return NamedPipeServerStreamAcl.Create(
            PipeName,
            PipeDirection.InOut,
            MaxInstances,
            PipeTransmissionMode.Byte,
            PipeOptions.Asynchronous,
            inBufferSize: 0,
            outBufferSize: 0,
            security);
    }

    /// <summary>The Windows user on the other end of the pipe. Call after reading from it.</summary>
    /// <remarks>
    /// Reading <see cref="WindowsIdentity.GetCurrent()"/> while impersonating makes .NET remember the
    /// impersonation in the current async context and impersonate again after every later await. Run
    /// in a copy of the context, the rest of the connection would otherwise run as the caller, not
    /// SYSTEM, and couldn't write the SYSTEM-only Chat message outbox.
    /// </remarks>
    internal static string IdentifyCaller(NamedPipeServerStream pipe)
    {
        var identityName = string.Empty;
        var context = ExecutionContext.Capture()
            ?? throw new InvalidOperationException("Execution context flow is suppressed; the caller can't be identified safely.");
        ExecutionContext.Run(
            context.CreateCopy(),
            _ => pipe.RunAsClient(() => identityName = WindowsIdentity.GetCurrent().Name),
            null);
        return WindowsUserName.FromIdentityName(identityName);
    }

    private async Task HandleConnectionAsync(NamedPipeServerStream pipe, CancellationToken cancellationToken)
    {
        var writeGate = new SemaphoreSlim(1, 1);
        Action<AiChatAccessView>? push = null;

        async Task WriteLineAsync(string line)
        {
            var bytes = Encoding.UTF8.GetBytes(line + "\n");
            await writeGate.WaitAsync(cancellationToken);
            try
            {
                await pipe.WriteAsync(bytes, cancellationToken);
                await pipe.FlushAsync(cancellationToken);
            }
            finally
            {
                writeGate.Release();
            }
        }

        try
        {
            await using (pipe)
            {
                var reader = new PipeLineReader(pipe, MaxLineBytes);

                // Windows only lets the Service impersonate after it has read from the pipe.
                var first = await reader.ReadLineAsync(cancellationToken);
                if (first is null)
                {
                    return;
                }

                string windowsUser;
                try
                {
                    windowsUser = IdentifyCaller(pipe);
                }
                catch (Exception ex)
                {
                    logError?.Invoke("The AI chat pipe could not identify its caller. Closing it.", ex);
                    return;
                }

                var session = new AiChatPipeSession(service, windowsUser);
                push = view => _ = WriteLineAsync(AiChatPipeSession.AccessPush(view)).ContinueWith(
                    task => _ = task.Exception,
                    TaskContinuationOptions.OnlyOnFaulted);
                service.Changed += push;

                for (var line = first; line is not null; line = await reader.ReadLineAsync(cancellationToken))
                {
                    if (line.Length > 0)
                    {
                        await WriteLineAsync(session.HandleLine(line));
                    }
                }
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
        catch (IOException)
        {
            // PrismCode went away.
        }
        catch (InvalidDataException ex)
        {
            logInformation?.Invoke($"Closed an AI chat pipe connection: {ex.Message}");
        }
        catch (Exception ex)
        {
            logError?.Invoke("An AI chat pipe connection failed.", ex);
        }
        finally
        {
            if (push is not null)
            {
                service.Changed -= push;
            }

            writeGate.Dispose();
        }
    }
}

/// <summary>Reads UTF-8 lines from a stream, refusing any longer than a limit.</summary>
internal sealed class PipeLineReader(Stream stream, int maxLineBytes)
{
    private readonly byte[] buffer = new byte[8192];
    private readonly MemoryStream line = new();
    private int start;
    private int end;

    /// <summary>The next line without its newline, or null at the end of the stream.</summary>
    public async Task<string?> ReadLineAsync(CancellationToken cancellationToken)
    {
        while (true)
        {
            var newline = Array.IndexOf(buffer, (byte)'\n', start, end - start);
            if (newline >= 0)
            {
                line.Write(buffer, start, newline - start);
                start = newline + 1;
                return TakeLine();
            }

            line.Write(buffer, start, end - start);
            start = end = 0;
            if (line.Length > maxLineBytes)
            {
                throw new InvalidDataException($"A request was longer than {maxLineBytes} bytes.");
            }

            var read = await stream.ReadAsync(buffer, cancellationToken);
            if (read == 0)
            {
                return line.Length > 0 ? TakeLine() : null;
            }

            end = read;
        }
    }

    private string TakeLine()
    {
        if (line.Length > maxLineBytes)
        {
            throw new InvalidDataException($"A request was longer than {maxLineBytes} bytes.");
        }

        var text = Encoding.UTF8.GetString(line.GetBuffer(), 0, (int)line.Length).TrimEnd('\r');
        line.SetLength(0);
        return text;
    }
}
