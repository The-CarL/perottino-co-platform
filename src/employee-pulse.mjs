// These clocks govern worker health only. They never schedule employee work.
// Allow enough time to pull the image and finish the first non-native turn.
const startupGrace = 10 * 60_000;
const heartbeatMs = 120_000;
const wakeGrace = 6 * 60_000;
const maxSleep = 3_600_000;

export function currentPulse(profile, pulse) {
  return profile.desiredState === 'active' && Number.isFinite(pulse?.at) &&
    pulse.generation === profile.generation && pulse.taskArn === profile.taskArn &&
    (profile.taskGeneration === undefined || profile.taskGeneration === profile.generation);
}

export function pulseStatus(profile, pulse, time = Date.now()) {
  if (profile.desiredState !== 'active') return 'inactive';
  if (!currentPulse(profile, pulse)) {
    return profile.taskArn && time > profile.taskBoundAt + startupGrace ? 'overdue' : 'starting';
  }
  // A reminder can be much farther away than the next inbox check. Only
  // consider the advertised time of that check, bounded by the settings range.
  const next = Math.min(pulse.nextPulseAt ?? 0, pulse.at + maxSleep);
  if (time > Math.max(pulse.at + heartbeatMs, next) + wakeGrace) return 'overdue';
  if (pulse.summary === 'idle' && next > time && next > pulse.at + heartbeatMs) return 'sleeping';
  return ['idle','worked','busy','deferred'].includes(pulse.summary) ? pulse.summary : 'unknown';
}
