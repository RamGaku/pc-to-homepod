// Links the Windows volume, and so the keyboard's volume keys, to the HomePod volume.
import { PcVolume } from "./windows.js";

const CHECK_EVERY = 10; // ms. Volume up also turns the PC speaker on, so it is heard for about this long.

/**
 * Until stop() the Windows volume shows the HomePod volume. stop() puts the old volume and mute back.
 * onVolume(0 to 1): someone changed the Windows volume.
 * onMute(true or false): the mute key was used; null means it should switch the present state.
 */
export class VolumeLink {
  #changed = 0;

  constructor(volume, keepMuted, onVolume, onMute) {
    Object.assign(this, { keepMuted, onVolume, onMute });
    try {
      this.pc = new PcVolume();
      this.before = this.pc.read();
      this.set(volume);
      if (keepMuted) this.pc.setMuted(true);
      this.muted = keepMuted || this.before.muted;
      this.timer = setInterval(() => this.#check(), CHECK_EVERY);
    } catch {
      this.stop(); // no output device
    }
  }

  set(volume) {
    try {
      this.pc?.setVolume(volume);
      this.last = this.pc?.read().volume;
    } catch {
      this.stop();
    }
  }

  #check() {
    try {
      const { volume, muted } = this.pc.read();
      if (Math.abs(volume - this.last) > 0.004) {
        this.last = volume;
        this.#changed = performance.now();
        this.onVolume(volume);
      }
      if (muted === this.muted) return;
      if (this.keepMuted) {
        this.pc.setMuted(true);
        // Volume up turns mute off too, just after it changes the volume (at 100% it changes nothing).
        if (performance.now() - this.#changed > 300 && volume < 0.995) this.onMute(null);
      } else {
        this.muted = muted;
        this.onMute(muted);
      }
    } catch {
      this.stop(); // the output was unplugged
    }
  }

  stop() {
    clearInterval(this.timer);
    try {
      if (this.before) {
        this.pc.setVolume(this.before.volume);
        if (this.keepMuted) this.pc.setMuted(this.before.muted);
      }
    } catch {
      // the output was unplugged
    }
    this.pc?.close();
    this.pc = this.before = null;
  }
}
