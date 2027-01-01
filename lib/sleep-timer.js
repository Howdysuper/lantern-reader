// Count elapsed wall time while playing, even if the browser suspends JavaScript.
// A voice switch isn't a pause. Only a real pause freezes the remaining time.
export class SleepTimer {
  duration = 0; remaining = 0; deadline = 0; alarm = null;
  constructor(expired) { this.expired = expired; }
  set(minutes, playing) {
    this.clearAlarm();
    this.remaining = this.duration = minutes * 60000;
    if (playing) this.resume();
  }
  clearAlarm() {
    clearTimeout(this.alarm);
    this.alarm = null; this.deadline = 0;
  }
  resume() {
    if (!this.duration || this.deadline) return;
    this.deadline = Date.now() + this.remaining;
    this.schedule();
  }
  schedule() {
    this.alarm = setTimeout(() => {
      if (this.deadline && !this.check()) this.schedule();
    }, Math.max(0, this.deadline - Date.now()));
  }
  pause() {
    if (!this.deadline) return;
    const left = this.deadline - Date.now();
    this.remaining = left > 0 ? Math.min(this.duration, left) : this.duration;
    this.clearAlarm();
  }
  check() {
    if (!this.deadline || Date.now() < this.deadline) return false;
    this.clearAlarm();
    this.remaining = this.duration;  // only a new Play starts the next countdown
    this.expired();
    return true;
  }
}
