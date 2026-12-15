using System.Text.Json;

namespace prismshared;

internal enum ChatRecordOutcome
{
    Recorded,
    /// <summary>AI chat is off.</summary>
    Off,
    /// <summary>The Service has never received AI chat access, so it keeps AI chat off.</summary>
    Unknown,
    /// <summary>The outbox is full, most likely because the PC has been offline for a long time.</summary>
    Full,
    /// <summary>The record couldn't be written.</summary>
    Failed
}

/// <summary>
/// Holds the Client's AI chat access, ends timed changes on time, and records Chat messages only
/// while AI chat is on (ADR 0009). Both checks happen under one lock, so a message is never
/// recorded after AI chat has turned off.
/// </summary>
internal sealed class AiChatService
{
    /// <summary>How often a running timed change's remaining time is saved, for a reboot mid-change.</summary>
    private static readonly TimeSpan SaveInterval = TimeSpan.FromSeconds(30);

    private readonly object gate = new();
    private readonly string statePath;
    private readonly ChatMessageOutbox outbox;
    private readonly Func<DateTimeOffset> utcNow;
    private readonly Func<long> tickNow;
    private readonly Action<string, Exception?>? logError;
    private AiChatAccessState? state;
    private AiChatAccessView lastView;
    private DateTimeOffset lastSavedUtc;

    public AiChatService(
        ChatMessageOutbox outbox,
        string? statePath = null,
        Func<DateTimeOffset>? utcNow = null,
        Func<long>? tickNow = null,
        Action<string, Exception?>? logError = null)
    {
        this.outbox = outbox;
        this.statePath = statePath ?? PrismPaths.AiChatAccessPath;
        this.utcNow = utcNow ?? (() => DateTimeOffset.UtcNow);
        this.tickNow = tickNow ?? (() => Environment.TickCount64);
        this.logError = logError;

        try
        {
            state = AiChatAccessStore.Read(this.statePath);
        }
        catch (Exception ex)
        {
            logError?.Invoke("The saved AI chat access could not be read. AI chat stays off until the server sends it.", ex);
        }

        lastSavedUtc = this.utcNow();
        lastView = AiChatAccessPlanner.View(state, lastSavedUtc);
    }

    /// <summary>Raised outside the lock whenever what PrismCode should show changes.</summary>
    public event Action<AiChatAccessView>? Changed;

    public AiChatAccessView Current
    {
        get
        {
            lock (gate)
            {
                return TickLocked().View;
            }
        }
    }

    /// <summary>Applies the <c>aiChat</c> object from a <c>connected</c> or <c>client-state</c> message.</summary>
    public void ApplyServer(JsonElement aiChat)
    {
        AiChatAccessView view;
        lock (gate)
        {
            var next = AiChatAccessPlanner.FromServer(aiChat, utcNow(), tickNow());
            if (next is null)
            {
                logError?.Invoke("The server sent AI chat access the Service couldn't read. Keeping the previous state.", null);
                return;
            }

            state = next;
            SaveLocked();
            view = AiChatAccessPlanner.View(state, utcNow());
            lastView = view;
        }

        Changed?.Invoke(view);
    }

    /// <summary>Ends a timed change whose time is up. Call about once a second.</summary>
    public void Tick()
    {
        AiChatAccessView? changed;
        lock (gate)
        {
            changed = TickLocked().Changed;
        }

        if (changed is not null)
        {
            Changed?.Invoke(changed);
        }
    }

    public (ChatRecordOutcome Outcome, AiChatAccessView Access) TryRecord(ChatMessageRecord record)
    {
        AiChatAccessView view;
        AiChatAccessView? changed;
        ChatRecordOutcome outcome;
        lock (gate)
        {
            (view, changed) = TickLocked();
            if (!view.Known)
            {
                outcome = ChatRecordOutcome.Unknown;
            }
            else if (!view.On)
            {
                outcome = ChatRecordOutcome.Off;
            }
            else
            {
                try
                {
                    outcome = outbox.TryAdd(record) ? ChatRecordOutcome.Recorded : ChatRecordOutcome.Full;
                }
                catch (Exception ex)
                {
                    logError?.Invoke("A Chat message could not be recorded, so PrismCode was told not to send it.", ex);
                    outcome = ChatRecordOutcome.Failed;
                }
            }
        }

        if (changed is not null)
        {
            Changed?.Invoke(changed);
        }

        return (outcome, view);
    }

    private (AiChatAccessView View, AiChatAccessView? Changed) TickLocked()
    {
        var nowUtc = utcNow();
        if (state is not null)
        {
            var hadTimed = state.Timed is not null;
            state = AiChatAccessPlanner.Tick(state, nowUtc, tickNow());
            if ((hadTimed && state.Timed is null) || nowUtc - lastSavedUtc >= SaveInterval)
            {
                SaveLocked();
            }
        }

        var view = AiChatAccessPlanner.View(state, nowUtc);
        // The end time moves a little on every tick, so only on/off and standing count as changes.
        var changed = view.Known != lastView.Known || view.On != lastView.On || view.StandingOn != lastView.StandingOn;
        if (changed)
        {
            lastView = view;
        }

        return (view, changed ? view : null);
    }

    private void SaveLocked()
    {
        if (state is null)
        {
            return;
        }

        try
        {
            AiChatAccessStore.Write(state, statePath);
            lastSavedUtc = utcNow();
        }
        catch (Exception ex)
        {
            logError?.Invoke("AI chat access could not be saved.", ex);
        }
    }
}
