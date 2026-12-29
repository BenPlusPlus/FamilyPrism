using System.Text.Json;

namespace prismshared;

/// <summary>One Chat message the Service recorded before PrismCode sent it to a model (ADR 0009).</summary>
public sealed record ChatMessageRecord(
    string RecordId,
    string WindowsUser,
    string Kind,
    string Provider,
    string? Model,
    string ThreadId,
    string? ThreadTitle,
    string? ProjectName,
    string Text,
    DateTimeOffset SentAt);

/// <summary>
/// Chat messages waiting to upload, one file each in the SYSTEM-only Config directory. A record
/// is written (and flushed) before PrismCode is told it may send, and deleted only after the
/// server accepted it. When the outbox is full, new records are refused, so AI chat stops rather
/// than sending messages that can't be logged.
/// </summary>
internal sealed class ChatMessageOutbox(string directory, int capacity = ChatMessageOutbox.DefaultCapacity)
{
    public const int DefaultCapacity = 5000;

    private readonly object gate = new();

    public static ChatMessageOutbox CreateDefault() => new(PrismPaths.ChatOutboxDirectory);

    public int Count
    {
        get
        {
            lock (gate)
            {
                return Directory.Exists(directory) ? Directory.GetFiles(directory, "*.json").Length : 0;
            }
        }
    }

    public bool TryAdd(ChatMessageRecord record)
    {
        lock (gate)
        {
            if (Directory.Exists(directory) && Directory.GetFiles(directory, "*.json").Length >= capacity)
            {
                return false;
            }

            AtomicJsonFileStore.Write(PathFor(record), record);
            return true;
        }
    }

    /// <summary>
    /// The oldest records, up to <paramref name="max"/>. Files that hold no valid record are dropped;
    /// ones that can't be opened right now, such as during a virus scan, are kept for the next try.
    /// </summary>
    public IReadOnlyList<ChatMessageRecord> Peek(int max, Action<string, Exception?>? logError = null)
    {
        lock (gate)
        {
            if (!Directory.Exists(directory))
            {
                return [];
            }

            var records = new List<ChatMessageRecord>();
            foreach (var path in Directory.GetFiles(directory, "*.json").Order(StringComparer.Ordinal))
            {
                if (records.Count >= max)
                {
                    break;
                }

                try
                {
                    var record = AtomicJsonFileStore.Read<ChatMessageRecord>(path);
                    if (record is not null)
                    {
                        records.Add(record);
                        continue;
                    }
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    logError?.Invoke($"A Chat message record could not be opened. It stays queued: {Path.GetFileName(path)}", ex);
                    continue;
                }
                catch (JsonException ex)
                {
                    logError?.Invoke($"A Chat message record could not be read and was dropped: {Path.GetFileName(path)}", ex);
                }

                TryDelete(path);
            }

            return records;
        }
    }

    public void Remove(IEnumerable<ChatMessageRecord> records)
    {
        lock (gate)
        {
            foreach (var record in records)
            {
                TryDelete(PathFor(record));
            }
        }
    }

    // Sorting by name is sorting by send time; the record id keeps names unique.
    private string PathFor(ChatMessageRecord record) => Path.Combine(
        directory,
        $"{record.SentAt.UtcTicks:D19}-{record.RecordId}.json");

    private static void TryDelete(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (IOException)
        {
        }
    }
}

internal static class ChatMessageUploader
{
    public const int BatchSize = 100;

    public static readonly TimeSpan PollInterval = TimeSpan.FromSeconds(10);

    /// <summary>Uploads everything waiting, a batch at a time. Returns how many records were uploaded.</summary>
    public static async Task<int> UploadPendingAsync(
        ChatMessageOutbox outbox,
        PrismApiClient apiClient,
        Func<bool> hasSecureConfiguration,
        Func<PrismConfiguration> loadConfiguration,
        Action<string, Exception?>? logError,
        CancellationToken cancellationToken)
    {
        if (!hasSecureConfiguration())
        {
            return 0;
        }

        var configuration = loadConfiguration();
        var uploaded = 0;
        while (true)
        {
            var batch = outbox.Peek(BatchSize, logError);
            if (batch.Count == 0)
            {
                return uploaded;
            }

            await apiClient.UploadChatMessagesAsync(configuration, batch, cancellationToken);
            outbox.Remove(batch);
            uploaded += batch.Count;
        }
    }

    public static async Task RunAsync(
        ChatMessageOutbox outbox,
        PrismApiClient apiClient,
        Action<string>? logInformation,
        Action<string, Exception?>? logError,
        CancellationToken cancellationToken)
    {
        using var timer = new PeriodicTimer(PollInterval);
        while (await timer.WaitForNextTickAsync(cancellationToken))
        {
            try
            {
                var uploaded = await UploadPendingAsync(
                    outbox,
                    apiClient,
                    MachineConfigurationStore.HasSecureConfiguration,
                    MachineConfigurationStore.Load,
                    logError,
                    cancellationToken);
                if (uploaded > 0)
                {
                    logInformation?.Invoke($"Uploaded {uploaded} Chat message(s).");
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                logError?.Invoke("Chat messages could not be uploaded. They stay queued.", ex);
            }
        }
    }
}
