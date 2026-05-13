/**
 * Check if the current time is within a property's operating hours.
 * Identical logic to the widget but for Node.js environment.
 */
function isWithinOperatingHours(oh) {
  if (!oh || !oh.enabled) return true;

  try {
    const now = new Date();
    // Use Intl to get local time in target timezone
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: oh.timezone || "UTC",
      weekday: 'long',
      hour: 'numeric',
      minute: 'numeric',
      hour12: false
    });

    const parts = formatter.formatToParts(now);
    let currentDay = "";
    let currentHour = 0;
    let currentMinute = 0;

    parts.forEach(p => {
      if (p.type === 'weekday') currentDay = p.value.toLowerCase();
      if (p.type === 'hour')    currentHour = parseInt(p.value, 10);
      if (p.type === 'minute')  currentMinute = parseInt(p.value, 10);
    });

    const schedule = oh.schedule && oh.schedule[currentDay];
    if (!schedule || !schedule.enabled) return false;

    // If open/close missing but enabled, treat as all-day
    if (!schedule.open || !schedule.close) return true;

    const nowMins = (currentHour * 60) + currentMinute;
    
    const openParts = schedule.open.split(":");
    const openMins = (parseInt(openParts[0], 10) * 60) + parseInt(openParts[1], 10);
    
    const closeParts = schedule.close.split(":");
    const closeMins = (parseInt(closeParts[0], 10) * 60) + parseInt(closeParts[1], 10);

    return nowMins >= openMins && nowMins <= closeMins;
  } catch (e) {
    console.error("[OperatingHours] Check failed:", e);
    return true; // Fail-open
  }
}

module.exports = { isWithinOperatingHours };
