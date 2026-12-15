using System.Net.WebSockets;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace prismshared;

public sealed class PrismAgentRuntime
{
    private readonly string hostMode;
    private readonly Action<string>? logInformation;
    private readonly Action<string, Exception?>? logError;
    private readonly PrismApiClient apiClient;
    private readonly DnsConfigurationService dnsConfigurationService;
    private readonly DnsOverlayRestorer overlayRestorer;
    private readonly InternetBlockService internetBlock;
    private readonly ClientUpdateCoordinator updateCoordinator;
    private readonly TrayWatchdog trayWatchdog;
    private readonly ChatMessageOutbox chatOutbox;
    private readonly AiChatService aiChat;
    private readonly string agentVersion = GetAssemblyVersion();
    private readonly object reportLock = new();
    private readonly SemaphoreSlim dnsGate = new(1, 1);
    private ClientUpdateCheckReport? publishedReport;

    // The startup check usually runs before the network is up at boot. If it fails, it stays
    // outstanding and the next websocket connect runs it again (ignoring the failure backoff)
    // instead of leaving the PC to wait for the next periodic check.
    private volatile bool startupCheckOutstanding = true;

    /// <summary>How often the service looks for a check-for-updates request from the tray.</summary>
    internal static readonly TimeSpan UpdateRequestPollInterval = TimeSpan.FromSeconds(2);

    /// <summary>How often No internet looks up the server and DNS servers again.</summary>
    internal static readonly TimeSpan InternetBlockRefreshInterval = TimeSpan.FromMinutes(1);

    public PrismAgentRuntime(
        string hostMode,
        Action<string>? logInformation = null,
        Action<string, Exception?>? logError = null,
        PrismApiClient? apiClient = null,
        DnsConfigurationService? dnsConfigurationService = null,
        ClientUpdateCoordinator? updateCoordinator = null,
        Action? requestStop = null,
        TrayWatchdog? trayWatchdog = null)
    {
        this.hostMode = hostMode;
        this.logInformation = logInformation;
        this.logError = logError;
        this.apiClient = apiClient ?? new PrismApiClient();
        this.dnsConfigurationService = dnsConfigurationService ?? new DnsConfigurationService();
        internetBlock = new InternetBlockService(logError: logError);
        overlayRestorer = new DnsOverlayRestorer(this.dnsConfigurationService, internetBlock, logError);
        this.updateCoordinator = updateCoordinator
            ?? ClientUpdateCoordinator.CreateDefault(
                hostMode,
                this.apiClient,
                requestStop ?? (() => { }),
                logInformation,
                logError);
        this.trayWatchdog = trayWatchdog ?? TrayWatchdog.CreateDefault(hostMode, logInformation, logError);
        chatOutbox = ChatMessageOutbox.CreateDefault();
        aiChat = new AiChatService(chatOutbox, logError: logError);
    }

    public async Task RunAsync(CancellationToken cancellationToken)
    {
        var retryDelay = TimeSpan.FromSeconds(5);
        var checkedOnStart = false;
        using var periodicCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var periodicUpdates = RunPeriodicUpdateChecksAsync(periodicCts.Token);
        var watchdog = trayWatchdog.RunAsync(periodicCts.Token);
        var manualUpdates = RunManualUpdateRequestsAsync(periodicCts.Token);
        var screenshotUploads = RunPendingScreenshotUploadsAsync(periodicCts.Token);
        var visitCollection = VisitCollector.RunAsync(apiClient, logInformation, logError, periodicCts.Token);
        var overlayWatch = RunDnsOverlayWatchAsync(periodicCts.Token);
        var internetBlockRefresh = RunInternetBlockRefreshAsync(periodicCts.Token);
        var aiChatWatch = RunAiChatWatchAsync(periodicCts.Token);
        var aiChatPipe = RunAiChatPipeAsync(periodicCts.Token);
        var chatUploads = ChatMessageUploader.RunAsync(chatOutbox, apiClient, logInformation, logError, periodicCts.Token);

        try
        {
            while (!cancellationToken.IsCancellationRequested)
            {
                PrismConfiguration configuration;

                try
                {
                    if (!MachineConfigurationStore.HasSecureConfiguration())
                    {
                        WriteStatus(
                            configuration: null,
                            PrismConnectionState.NotConfigured,
                            "Waiting for setup.",
                            lastError: null);

                        await Task.Delay(TimeSpan.FromSeconds(15), cancellationToken);
                        continue;
                    }

                    configuration = MachineConfigurationStore.Load();
                }
                catch (CryptographicException ex)
                {
                    logError?.Invoke("The stored Family Prism credentials could not be decrypted.", ex);
                    WriteStatus(
                        configuration: null,
                        PrismConnectionState.Error,
                        "Stored credentials could not be read. Run setup again.",
                        lastError: ex.Message);

                    await Task.Delay(TimeSpan.FromSeconds(30), cancellationToken);
                    continue;
                }
                catch (Exception ex)
                {
                    logError?.Invoke("The Family Prism agent could not load its configuration.", ex);
                    WriteStatus(
                        configuration: null,
                        PrismConnectionState.Error,
                        "The agent configuration could not be loaded.",
                        lastError: ex.Message);

                    await Task.Delay(retryDelay, cancellationToken);
                    retryDelay = NextRetryDelay(retryDelay);
                    continue;
                }

                try
                {
                    if (!checkedOnStart)
                    {
                        checkedOnStart = true;
                        if (await TryCheckForUpdateAsync(
                            configuration,
                            ClientUpdateCheckTrigger.Start,
                            cancellationToken))
                        {
                            break;
                        }
                    }

                    await RunSocketSessionAsync(configuration, cancellationToken);
                    retryDelay = TimeSpan.FromSeconds(5);
                }
                catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex)
                {
                    logError?.Invoke("The Family Prism websocket connection failed.", ex);
                    WriteStatus(
                        configuration,
                        PrismConnectionState.Error,
                        "The connection to the server was lost. Retrying...",
                        lastError: ex.Message);

                    await Task.Delay(retryDelay, cancellationToken);
                    retryDelay = NextRetryDelay(retryDelay);
                }
            }
        }
        finally
        {
            periodicCts.Cancel();
            try
            {
                await periodicUpdates;
            }
            catch (OperationCanceledException)
            {
            }

            try
            {
                await watchdog;
            }
            catch (OperationCanceledException)
            {
            }

            try
            {
                await manualUpdates;
            }
            catch (OperationCanceledException)
            {
            }

            try
            {
                await screenshotUploads;
            }
            catch (OperationCanceledException)
            {
            }

            try
            {
                await visitCollection;
            }
            catch (OperationCanceledException)
            {
            }

            try
            {
                await overlayWatch;
            }
            catch (OperationCanceledException)
            {
            }

            try
            {
                await internetBlockRefresh;
            }
            catch (OperationCanceledException)
            {
            }

            foreach (var aiChatTask in new[] { aiChatWatch, aiChatPipe, chatUploads })
            {
                try
                {
                    await aiChatTask;
                }
                catch (OperationCanceledException)
                {
                }
            }
        }
    }

    private async Task RunSocketSessionAsync(PrismConfiguration configuration, CancellationToken cancellationToken)
    {
        WriteStatus(
            configuration,
            PrismConnectionState.Connecting,
            "Connecting to the server...",
            lastError: null);

        using var websocket = new ClientWebSocket();
        websocket.Options.SetRequestHeader("x-client-id", configuration.ClientId);
        websocket.Options.SetRequestHeader("Authorization", $"Bearer {configuration.Credential}");

        var websocketUri = BuildWebsocketUri(configuration);
        await websocket.ConnectAsync(websocketUri, cancellationToken);
        await SendIdentifyMessageAsync(websocket, cancellationToken);
        logInformation?.Invoke($"Connected to {websocketUri}.");

        WriteStatus(
            configuration,
            PrismConnectionState.Connected,
            "Connected to the server.",
            lastError: null,
            lastConnectedAtUtc: DateTimeOffset.UtcNow);

        if (await TryCheckForUpdateAsync(
            configuration,
            startupCheckOutstanding ? ClientUpdateCheckTrigger.Start : ClientUpdateCheckTrigger.WebsocketConnect,
            cancellationToken))
        {
            return;
        }

        var buffer = new byte[8192];
        using var messageBuffer = new MemoryStream();

        while (!cancellationToken.IsCancellationRequested && websocket.State == WebSocketState.Open)
        {
            var result = await websocket.ReceiveAsync(buffer, cancellationToken);

            if (result.MessageType == WebSocketMessageType.Close)
            {
                break;
            }

            messageBuffer.Write(buffer, 0, result.Count);

            if (!result.EndOfMessage)
            {
                continue;
            }

            var payload = Encoding.UTF8.GetString(messageBuffer.GetBuffer(), 0, (int)messageBuffer.Length);
            messageBuffer.SetLength(0);

            ProcessSocketMessage(configuration, payload, cancellationToken);
        }

        WriteStatus(
            configuration,
            PrismConnectionState.Disconnected,
            "Disconnected from the server. Retrying...",
            lastError: null);
    }

    private async Task RunPeriodicUpdateChecksAsync(CancellationToken cancellationToken)
    {
        // Wake every RetryPollInterval so a failed check is retried once its backoff expires,
        // but only run a full periodic check every PeriodicCheckInterval.
        using var timer = new PeriodicTimer(ClientUpdateSchedule.RetryPollInterval);
        var lastPeriodicAtUtc = DateTimeOffset.UtcNow;
        while (await timer.WaitForNextTickAsync(cancellationToken))
        {
            try
            {
                if (!MachineConfigurationStore.HasSecureConfiguration())
                {
                    continue;
                }

                var now = DateTimeOffset.UtcNow;
                var trigger = ClientUpdateCheckTrigger.Retry;
                if (now - lastPeriodicAtUtc >= ClientUpdateSchedule.PeriodicCheckInterval)
                {
                    trigger = ClientUpdateCheckTrigger.Periodic;
                    lastPeriodicAtUtc = now;
                }

                var configuration = MachineConfigurationStore.Load();
                if (await TryCheckForUpdateAsync(configuration, trigger, cancellationToken))
                {
                    return;
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                logError?.Invoke("The Family Prism client update check failed.", ex);
            }
        }
    }

    private async Task RunManualUpdateRequestsAsync(CancellationToken cancellationToken)
    {
        using var timer = new PeriodicTimer(UpdateRequestPollInterval);
        while (await timer.WaitForNextTickAsync(cancellationToken))
        {
            try
            {
                if (!UpdateCheckRequestStore.TryTake(DateTimeOffset.UtcNow))
                {
                    continue;
                }

                logInformation?.Invoke("Update check requested from the tray.");
                if (!MachineConfigurationStore.HasSecureConfiguration())
                {
                    PublishUpdateResult(DateTimeOffset.UtcNow, "Finish setup before checking for updates.");
                    continue;
                }

                PublishUpdateResult(DateTimeOffset.UtcNow, UpdateCheckRequestStore.InProgressMessage);
                var reportBefore = updateCoordinator.LastReport;
                var configuration = MachineConfigurationStore.Load();
                if (await TryCheckForUpdateAsync(configuration, ClientUpdateCheckTrigger.Manual, cancellationToken))
                {
                    return;
                }

                if (ReferenceEquals(reportBefore, updateCoordinator.LastReport))
                {
                    // The check did not run, most likely because another check held the gate.
                    PublishUpdateResult(DateTimeOffset.UtcNow, "Another update check was already running. Try again shortly.");
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                logError?.Invoke("The requested client update check failed.", ex);
                PublishUpdateResult(DateTimeOffset.UtcNow, $"The update check failed: {ex.Message}");
            }
        }
    }

    private async Task RunPendingScreenshotUploadsAsync(CancellationToken cancellationToken)
    {
        using var timer = new PeriodicTimer(UpdateRequestPollInterval);
        while (await timer.WaitForNextTickAsync(cancellationToken))
        {
            try
            {
                if (!await PendingScreenshotUploader.TryUploadPendingAsync(apiClient, cancellationToken))
                {
                    continue;
                }

                logInformation?.Invoke("Uploaded a screenshot captured by the tray.");
                PrismStatusStore.Update(current => current with
                {
                    LastError = null,
                    StatusMessage = current.ConnectionState == PrismConnectionState.Connected
                        ? "Connected to the server. Screenshot uploaded."
                        : current.StatusMessage
                });
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                logError?.Invoke("The pending screenshot could not be uploaded.", ex);
                try
                {
                    PrismStatusStore.Update(current => current with
                    {
                        LastError = ex.Message,
                        StatusMessage = current.ConnectionState == PrismConnectionState.Connected
                            ? "Connected to the server. Screenshot upload failed."
                            : current.StatusMessage
                    });
                }
                catch (Exception statusEx)
                {
                    logError?.Invoke("The screenshot upload error could not be written to the status file.", statusEx);
                }
            }
        }
    }

    private async Task<bool> TryCheckForUpdateAsync(
        PrismConfiguration configuration,
        ClientUpdateCheckTrigger trigger,
        CancellationToken cancellationToken)
    {
        try
        {
            var outcome = await updateCoordinator.CheckAsync(configuration, cancellationToken, trigger);
            if (trigger == ClientUpdateCheckTrigger.Start && outcome != ClientUpdateOutcome.Failed)
            {
                startupCheckOutstanding = false;
            }

            PublishLatestReport();
            if (outcome != ClientUpdateOutcome.StagedAndRestarting)
            {
                return false;
            }

            try
            {
                await Task.Delay(Timeout.Infinite, cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
            }

            return true;
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            logError?.Invoke("The Family Prism client update check failed.", ex);
            return false;
        }
    }

    private void PublishLatestReport()
    {
        var report = updateCoordinator.LastReport;
        lock (reportLock)
        {
            if (report is null || ReferenceEquals(report, publishedReport))
            {
                return;
            }

            publishedReport = report;
        }

        PublishUpdateResult(report.CheckedAtUtc, report.Summary);
    }

    private void PublishUpdateResult(DateTimeOffset checkedAtUtc, string summary)
    {
        try
        {
            PrismStatusStore.Update(current => current with
            {
                AgentVersion = agentVersion,
                LastUpdateCheckAtUtc = checkedAtUtc,
                LastUpdateCheckResult = summary
            });
        }
        catch (Exception ex)
        {
            logError?.Invoke("The update check result could not be written to the status file.", ex);
        }
    }

    private void ProcessSocketMessage(
        PrismConfiguration configuration,
        string payload,
        CancellationToken cancellationToken)
    {
        using var json = JsonDocument.Parse(payload);
        var root = json.RootElement;
        var type = root.TryGetProperty("type", out var typeProperty)
            ? typeProperty.GetString()
            : null;

        switch (type)
        {
            case "connected":
                var name = root.TryGetProperty("name", out var nameProperty)
                    ? nameProperty.GetString()
                    : configuration.ClientName;

                ApplyHistoryCollection(root);
                ApplyAiChat(root);
                logInformation?.Invoke($"Family Prism connection acknowledged for {name ?? configuration.ClientName}.");
                WriteStatus(
                    configuration with { ClientName = name ?? configuration.ClientName },
                    PrismConnectionState.Connected,
                    "Connected to the server.",
                    lastError: null,
                    lastConnectedAtUtc: DateTimeOffset.UtcNow);
                break;

            case "client-state":
                ApplyHistoryCollection(root);
                ApplyAiChat(root);
                break;

            case "display-message":
                var messageId = root.TryGetProperty("messageId", out var idProperty)
                    ? idProperty.GetString()
                    : null;
                var text = root.TryGetProperty("text", out var textProperty)
                    ? textProperty.GetString()
                    : null;

                logInformation?.Invoke($"Received display-message '{messageId ?? "(no id)"}'.");
                WriteStatus(
                    configuration,
                    PrismConnectionState.Connected,
                    "Connected to the server.",
                    lastError: null,
                    lastMessageId: messageId,
                    lastMessageText: text,
                    lastMessageReceivedAtUtc: DateTimeOffset.UtcNow);
                break;

            case "take-screenshot":
                PendingScreenshotRequestStore.Write(new PendingScreenshotRequestPayload(DateTimeOffset.UtcNow));
                logInformation?.Invoke("Queued a take-screenshot request for the interactive tray session.");
                WriteStatus(
                    configuration,
                    PrismConnectionState.Connected,
                    "Connected to the server. Screenshot requested.",
                    lastError: null);
                break;

            case "apply-dns":
                var dnsCommand = JsonSerializer.Deserialize<ApplyDnsCommand>(
                    root.GetRawText(),
                    new JsonSerializerOptions(JsonSerializerDefaults.Web));

                if (dnsCommand is null || string.IsNullOrWhiteSpace(dnsCommand.CommandId))
                {
                    logInformation?.Invoke("Received an invalid apply-dns command.");
                    break;
                }

                _ = ProcessApplyDnsCommandAsync(configuration, dnsCommand, cancellationToken);
                break;

            default:
                logInformation?.Invoke($"Received websocket message of type '{type ?? "unknown"}'.");
                WriteStatus(
                    configuration,
                    PrismConnectionState.Connected,
                    $"Connected to the server. Last message type: {type ?? "unknown"}.",
                    lastError: null);
                break;
        }
    }

    private void ApplyHistoryCollection(JsonElement root)
    {
        if (!root.TryGetProperty("historyCollection", out var property)
            || (property.ValueKind != JsonValueKind.True && property.ValueKind != JsonValueKind.False))
        {
            return;
        }

        try
        {
            VisitCollector.SetHistoryCollection(property.GetBoolean());
        }
        catch (Exception ex)
        {
            logError?.Invoke("History collection state could not be saved.", ex);
        }
    }

    private void ApplyAiChat(JsonElement root)
    {
        if (!root.TryGetProperty("aiChat", out var property))
        {
            return;
        }

        try
        {
            aiChat.ApplyServer(property);
        }
        catch (Exception ex)
        {
            logError?.Invoke("AI chat access could not be applied.", ex);
        }
    }

    /// <summary>Ends timed AI chat changes on time, even while offline (ADR 0009).</summary>
    private async Task RunAiChatWatchAsync(CancellationToken cancellationToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        while (await timer.WaitForNextTickAsync(cancellationToken))
        {
            try
            {
                aiChat.Tick();
            }
            catch (Exception ex)
            {
                logError?.Invoke("The AI chat time limit watch failed.", ex);
            }
        }
    }

    private async Task RunAiChatPipeAsync(CancellationToken cancellationToken)
    {
        var server = new AiChatPipeServer(aiChat, logInformation, logError);
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                await server.RunAsync(cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                logError?.Invoke("The AI chat pipe stopped. Restarting it.", ex);
                await Task.Delay(TimeSpan.FromSeconds(5), cancellationToken);
            }
        }
    }

    private async Task RunDnsOverlayWatchAsync(CancellationToken cancellationToken)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                await TickDnsOverlayAsync(cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                logError?.Invoke("The Family Prism DNS overlay watch failed.", ex);
            }

            try
            {
                await Task.Delay(TimeSpan.FromSeconds(1), cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
        }
    }

    private async Task RunInternetBlockRefreshAsync(CancellationToken cancellationToken)
    {
        var reconciled = false;
        while (!cancellationToken.IsCancellationRequested)
        {
            try
            {
                await dnsGate.WaitAsync(cancellationToken);
                try
                {
                    // The first pass makes the firewall match the saved state; later passes only
                    // follow server and DNS server address changes while No internet is on.
                    var result = reconciled
                        ? await internetBlock.RefreshAsync(cancellationToken)
                        : await internetBlock.ReconcileAsync(cancellationToken);
                    reconciled = reconciled || result.Succeeded;

                    if (!result.Succeeded)
                    {
                        logError?.Invoke($"No internet could not be brought up to date. {result.Error}", null);
                    }
                }
                finally
                {
                    dnsGate.Release();
                }
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                logError?.Invoke("The Family Prism No internet refresh failed.", ex);
            }

            try
            {
                await Task.Delay(InternetBlockRefreshInterval, cancellationToken);
            }
            catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
            {
                return;
            }
        }
    }

    private async Task TickDnsOverlayAsync(CancellationToken cancellationToken)
    {
        await dnsGate.WaitAsync(cancellationToken);
        try
        {
            var state = DnsOverlayStateStore.Read();
            if (state is null)
            {
                return;
            }

            var nowUtc = DateTimeOffset.UtcNow;
            var nowTick = Environment.TickCount64;
            var remaining = DnsOverlayRemaining.Compute(
                TimeSpan.FromMilliseconds(state.RemainingMs),
                state.LastTickMs,
                nowTick,
                state.ExpiresAtUtc,
                nowUtc);

            if (remaining.TotalMilliseconds < state.RemainingMs)
            {
                DnsOverlayStateStore.Write(state with
                {
                    RemainingMs = (long)remaining.TotalMilliseconds,
                    LastTickMs = nowTick
                });
            }

            if (remaining > TimeSpan.Zero)
            {
                return;
            }

            if (!MachineConfigurationStore.HasSecureConfiguration())
            {
                return;
            }

            var configuration = MachineConfigurationStore.Load();
            await RestoreStandingDnsAsync(configuration, state, nowTick, cancellationToken);
        }
        finally
        {
            dnsGate.Release();
        }
    }

    private async Task ProcessApplyDnsCommandAsync(
        PrismConfiguration configuration,
        ApplyDnsCommand command,
        CancellationToken cancellationToken)
    {
        await dnsGate.WaitAsync(cancellationToken);
        try
        {
            var current = DnsOverlayStateStore.Read();
            var plan = DnsOverlayPlanner.Plan(command, current, DateTimeOffset.UtcNow);

            switch (plan.Kind)
            {
                case DnsOverlayPlanKind.SkipExpired:
                    // The skipped overlay never took effect, so any saved overlay state belongs to
                    // the overlay still on the adapter (or a restore still in progress). Clearing
                    // it here would leave that overlay in place with nothing to restore it.
                    logInformation?.Invoke("Skipped an expired DNS overlay.");
                    return;

                case DnsOverlayPlanKind.ExtendOverlay:
                    if (current is not null)
                    {
                        var added = plan.Remaining - TimeSpan.FromMilliseconds(current.RemainingMs);
                        if (added < TimeSpan.Zero)
                        {
                            added = TimeSpan.Zero;
                        }

                        DnsOverlayStateStore.Write(current with
                        {
                            ExpiresAtUtc = command.ExpiresAt ?? current.ExpiresAtUtc,
                            RemainingMs = (long)plan.Remaining.TotalMilliseconds,
                            LastTickMs = Environment.TickCount64
                        });

                        if (command.BlockInternet)
                        {
                            await internetBlock.EnableAsync(cancellationToken);
                        }
                        else if (!command.ResetToDhcp && !string.IsNullOrWhiteSpace(command.PrimaryIp))
                        {
                            dnsConfigurationService.Apply(command.PrimaryIp, command.SecondaryIp);
                        }

                        logInformation?.Invoke("Extended the DNS overlay.");
                        WriteDnsNotice(
                            configuration,
                            $"{command.CommandId}:{command.ExpiresAt:O}",
                            DnsProfileNotice.Extended(command, added, plan.Remaining));
                    }

                    return;

                case DnsOverlayPlanKind.ApplyIndefinite:
                    DnsOverlayStateStore.Clear();
                    await ApplyAndReportDnsAsync(configuration, command, persistOverlay: false, plan.Remaining, cancellationToken);
                    return;

                default:
                    await ApplyAndReportDnsAsync(configuration, command, persistOverlay: true, plan.Remaining, cancellationToken);
                    return;
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
        }
        catch (Exception ex)
        {
            logError?.Invoke("The Family Prism DNS command failed.", ex);

            try
            {
                await apiClient.ReportDnsResultAsync(
                    configuration,
                    new DnsDirectiveResult(command.CommandId, "failed", ex.Message),
                    CancellationToken.None);
            }
            catch (Exception reportEx)
            {
                logError?.Invoke("The Family Prism DNS failure report could not be sent.", reportEx);
            }

            WriteStatus(
                configuration,
                PrismConnectionState.Connected,
                "Connected to the server. DNS settings failed.",
                lastError: ex.Message);
        }
        finally
        {
            dnsGate.Release();
        }
    }

    private async Task ApplyAndReportDnsAsync(
        PrismConfiguration configuration,
        ApplyDnsCommand command,
        bool persistOverlay,
        TimeSpan remaining,
        CancellationToken cancellationToken)
    {
        var result = await ApplyInternetProfileAsync(command, cancellationToken);

        if (persistOverlay && result.Succeeded)
        {
            DnsOverlayStateStore.Write(DnsOverlayStateStore.FromCommand(
                command,
                remaining,
                Environment.TickCount64));
        }
        else if (!result.Succeeded)
        {
            DnsOverlayStateStore.Clear();
        }

        var status = result.Succeeded ? "applied" : "failed";
        await apiClient.ReportDnsResultAsync(
            configuration,
            new DnsDirectiveResult(command.CommandId, status, result.Error),
            cancellationToken);

        WriteStatus(
            configuration,
            PrismConnectionState.Connected,
            result.Succeeded
                ? "Connected to the server. DNS settings applied."
                : "Connected to the server. DNS settings failed.",
            lastError: result.Error,
            lastDnsNoticeId: result.Succeeded ? command.CommandId : null,
            lastDnsNoticeText: result.Succeeded ? DnsProfileNotice.Applied(command, remaining) : null);
    }

    /// <summary>
    /// No internet turns the firewall block on and leaves DNS alone. Any other profile writes DNS
    /// and then lifts the block; if DNS fails the block stays, so a failure never opens the PC up.
    /// </summary>
    private async Task<InternetBlockResult> ApplyInternetProfileAsync(
        ApplyDnsCommand command,
        CancellationToken cancellationToken)
    {
        if (command.BlockInternet)
        {
            return await internetBlock.EnableAsync(cancellationToken);
        }

        DnsConfigurationApplyResult dns;
        if (command.ResetToDhcp)
        {
            dns = dnsConfigurationService.ResetToDhcp();
        }
        else
        {
            if (string.IsNullOrWhiteSpace(command.PrimaryIp))
            {
                throw new InvalidOperationException("The DNS command did not include a primary DNS server.");
            }

            dns = dnsConfigurationService.Apply(command.PrimaryIp, command.SecondaryIp);
        }

        return dns.Succeeded
            ? internetBlock.Disable()
            : new InternetBlockResult(false, dns.Error);
    }

    private async Task RestoreStandingDnsAsync(
        PrismConfiguration configuration,
        DnsOverlayPersistedState state,
        long nowTick,
        CancellationToken cancellationToken)
    {
        var result = await overlayRestorer.RestoreAsync(
            state,
            (directiveResult, ct) => apiClient.ReportDnsResultAsync(configuration, directiveResult, ct),
            nowTick,
            cancellationToken);

        switch (result.Outcome)
        {
            case DnsOverlayRestoreOutcome.Restored:
                if (result.StandingAppliedNow)
                {
                    logInformation?.Invoke("Restored standing DNS after the DNS overlay ended.");
                }

                WriteStatus(
                    configuration,
                    PrismConnectionState.Connected,
                    "Connected to the server. Standing DNS restored.",
                    lastError: null,
                    lastDnsNoticeId: state.RestoreCommandId,
                    lastDnsNoticeText: DnsProfileNotice.Restored(state));
                return;

            case DnsOverlayRestoreOutcome.RestoredReportPending when result.StandingAppliedNow:
                // Likely offline (e.g. just woke from sleep). Tell the user now; the connection
                // state is left alone because the report failing says nothing good about it.
                logInformation?.Invoke("Restored standing DNS after the DNS overlay ended; the server report will be retried.");
                PrismStatusStore.Update(currentStatus => currentStatus with
                {
                    LastDnsNoticeId = state.RestoreCommandId,
                    LastDnsNoticeText = DnsProfileNotice.Restored(state)
                });
                return;

            case DnsOverlayRestoreOutcome.AdaptersNotReady:
                logInformation?.Invoke("No network adapter is up to restore standing DNS yet; retrying.");
                return;

            case DnsOverlayRestoreOutcome.Failed:
                logError?.Invoke($"Standing DNS could not be restored; retrying. {result.Error}", null);
                PrismStatusStore.Update(currentStatus => currentStatus with
                {
                    StatusMessage = "Standing DNS restore failed. Retrying.",
                    LastError = result.Error
                });
                return;
        }
    }

    private void WriteStatus(
        PrismConfiguration? configuration,
        PrismConnectionState connectionState,
        string statusMessage,
        string? lastError,
        string? lastMessageId = null,
        string? lastMessageText = null,
        DateTimeOffset? lastConnectedAtUtc = null,
        DateTimeOffset? lastMessageReceivedAtUtc = null,
        string? lastDnsNoticeId = null,
        string? lastDnsNoticeText = null)
    {
        PrismStatusStore.Update(currentStatus => currentStatus with
        {
            AgentVersion = agentVersion,
            IsSetupComplete = configuration is not null,
            HostMode = hostMode,
            ConnectionState = connectionState,
            StatusMessage = statusMessage,
            ServerBaseUrl = configuration?.ServerBaseUrl ?? currentStatus.ServerBaseUrl,
            ClientId = configuration?.ClientId ?? currentStatus.ClientId,
            ClientName = configuration?.ClientName ?? currentStatus.ClientName,
            LastError = lastError,
            LastMessageId = lastMessageId ?? currentStatus.LastMessageId,
            LastMessageText = lastMessageText ?? currentStatus.LastMessageText,
            LastConnectedAtUtc = lastConnectedAtUtc ?? currentStatus.LastConnectedAtUtc,
            LastMessageReceivedAtUtc = lastMessageReceivedAtUtc ?? currentStatus.LastMessageReceivedAtUtc,
            LastDnsNoticeId = lastDnsNoticeId ?? currentStatus.LastDnsNoticeId,
            LastDnsNoticeText = lastDnsNoticeText ?? currentStatus.LastDnsNoticeText
        });
    }

    private void WriteDnsNotice(PrismConfiguration configuration, string noticeId, string text)
    {
        WriteStatus(
            configuration,
            PrismConnectionState.Connected,
            "Connected to the server. DNS settings applied.",
            lastError: null,
            lastDnsNoticeId: noticeId,
            lastDnsNoticeText: text);
    }

    private static async Task SendIdentifyMessageAsync(
        ClientWebSocket websocket,
        CancellationToken cancellationToken)
    {
        var payload = JsonSerializer.Serialize(new
        {
            type = "identify",
            windowsUser = WindowsUserName.FromIdentityName(
                System.Security.Principal.WindowsIdentity.GetCurrent()?.Name),
            version = GetAssemblyVersion()
        });

        await websocket.SendAsync(
            Encoding.UTF8.GetBytes(payload),
            WebSocketMessageType.Text,
            true,
            cancellationToken);
    }

    public static string GetAssemblyVersion()
    {
        var assembly = typeof(PrismAgentRuntime).Assembly;
        var informational = assembly
            .GetCustomAttribute<AssemblyInformationalVersionAttribute>()
            ?.InformationalVersion;
        var raw = informational ?? assembly.GetName().Version?.ToString() ?? string.Empty;
        var plusIndex = raw.IndexOf('+');
        return plusIndex >= 0 ? raw[..plusIndex] : raw;
    }

    private static Uri BuildWebsocketUri(PrismConfiguration configuration)
    {
        var endpoint = new Uri(new Uri(configuration.ServerBaseUrl), configuration.WebsocketPath);
        var builder = new UriBuilder(endpoint)
        {
            Scheme = endpoint.Scheme == Uri.UriSchemeHttps ? "wss" : "ws"
        };

        return builder.Uri;
    }

    private static TimeSpan NextRetryDelay(TimeSpan currentDelay)
    {
        var nextDelay = TimeSpan.FromSeconds(currentDelay.TotalSeconds * 2);
        return nextDelay > TimeSpan.FromMinutes(1)
            ? TimeSpan.FromMinutes(1)
            : nextDelay;
    }
}
