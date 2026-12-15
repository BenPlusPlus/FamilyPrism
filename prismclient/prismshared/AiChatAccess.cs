using System.Text.Json;

namespace prismshared;

/// <summary>A timed AI chat change, as the Service tracks it while it runs (ADR 0009).</summary>
internal sealed record AiChatTimedState(
    bool On,
    DateTimeOffset ExpiresAtUtc,
    long RemainingMs,
    long LastTickMs);

/// <summary>The Service's saved copy of a Client's AI chat access, in the SYSTEM-only Config directory.</summary>
internal sealed record AiChatAccessState(
    bool StandingOn,
    AiChatTimedState? Timed,
    DateTimeOffset ReceivedAtUtc)
{
    public bool EffectiveOn => Timed?.On ?? StandingOn;
}

/// <summary>What PrismCode is told: whether AI chat is on now and, if a timed change runs, when it ends.</summary>
public sealed record AiChatAccessView(bool Known, bool On, bool StandingOn, DateTimeOffset? ChangesAtUtc)
{
    public static readonly AiChatAccessView Unknown = new(false, false, false, null);
}

internal static class AiChatAccessPlanner
{
    /// <summary>
    /// Reads the server's <c>aiChat</c> object. The timed deadline is measured against the server's
    /// time, so a wrong PC clock doesn't stretch or shrink it. Returns null when the payload is unusable.
    /// </summary>
    public static AiChatAccessState? FromServer(JsonElement aiChat, DateTimeOffset nowUtc, long nowTickMs)
    {
        if (aiChat.ValueKind != JsonValueKind.Object
            || !TryReadAccess(aiChat, "standing", out var standingOn))
        {
            return null;
        }

        AiChatTimedState? timed = null;
        if (aiChat.TryGetProperty("timed", out var timedElement) && timedElement.ValueKind == JsonValueKind.Object)
        {
            if (!TryReadAccess(timedElement, "access", out var timedOn)
                || !TryReadTime(timedElement, "expiresAt", out var expiresAt))
            {
                return null;
            }

            var serverNow = TryReadTime(aiChat, "serverTime", out var serverTime) ? serverTime : nowUtc;
            var remaining = expiresAt - serverNow;
            if (remaining > TimeSpan.Zero && timedOn != standingOn)
            {
                timed = new AiChatTimedState(
                    timedOn,
                    nowUtc + remaining,
                    (long)remaining.TotalMilliseconds,
                    nowTickMs);
            }
        }

        return new AiChatAccessState(standingOn, timed, nowUtc);
    }

    /// <summary>
    /// Counts down a timed change with both clocks. A timed "on" ends at the earlier deadline, so
    /// setting the clock back can't add time (ADR 0002). A timed "off" ends at the later one, so
    /// setting the clock forward can't end it early. Remaining time never increases.
    /// </summary>
    public static AiChatAccessState Tick(AiChatAccessState state, DateTimeOffset nowUtc, long nowTickMs)
    {
        if (state.Timed is not { } timed)
        {
            return state;
        }

        var persisted = TimeSpan.FromMilliseconds(timed.RemainingMs);
        var tickDelta = nowTickMs - timed.LastTickMs;
        var monotonic = persisted - (tickDelta <= 0 ? TimeSpan.Zero : TimeSpan.FromMilliseconds(tickDelta));
        var wall = timed.ExpiresAtUtc - nowUtc;

        var remaining = timed.On
            ? Min(monotonic, wall)
            : Min(persisted, Max(monotonic, wall));

        if (remaining <= TimeSpan.Zero)
        {
            return state with { Timed = null };
        }

        return state with
        {
            Timed = timed with
            {
                RemainingMs = (long)remaining.TotalMilliseconds,
                LastTickMs = nowTickMs
            }
        };
    }

    public static AiChatAccessView View(AiChatAccessState? state, DateTimeOffset nowUtc)
    {
        if (state is null)
        {
            return AiChatAccessView.Unknown;
        }

        DateTimeOffset? changesAt = state.Timed is { } timed
            ? nowUtc + TimeSpan.FromMilliseconds(timed.RemainingMs)
            : null;
        return new AiChatAccessView(true, state.EffectiveOn, state.StandingOn, changesAt);
    }

    private static bool TryReadAccess(JsonElement element, string name, out bool on)
    {
        on = false;
        if (!element.TryGetProperty(name, out var property) || property.ValueKind != JsonValueKind.String)
        {
            return false;
        }

        switch (property.GetString())
        {
            case "on":
                on = true;
                return true;
            case "off":
                return true;
            default:
                return false;
        }
    }

    private static bool TryReadTime(JsonElement element, string name, out DateTimeOffset value)
    {
        value = default;
        return element.TryGetProperty(name, out var property)
            && property.ValueKind == JsonValueKind.String
            && DateTimeOffset.TryParse(property.GetString(), out value);
    }

    private static TimeSpan Min(TimeSpan left, TimeSpan right) => left < right ? left : right;

    private static TimeSpan Max(TimeSpan left, TimeSpan right) => left > right ? left : right;
}

internal static class AiChatAccessStore
{
    public static AiChatAccessState? Read(string? path = null)
    {
        try
        {
            return AtomicJsonFileStore.Read<AiChatAccessState>(path ?? PrismPaths.AiChatAccessPath);
        }
        catch (JsonException)
        {
            // A damaged file reads as unknown, which keeps AI chat off until the server resends it.
            return null;
        }
    }

    public static void Write(AiChatAccessState state, string? path = null)
    {
        AtomicJsonFileStore.Write(path ?? PrismPaths.AiChatAccessPath, state);
    }
}
