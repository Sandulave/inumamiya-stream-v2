// A deterministic Twitch SDK substitute used only by the browser tests.
function playerFixture() {
  class Player extends EventTarget {
    static READY = 'ready';
    static PLAYING = 'playing';
    static PLAYBACK_BLOCKED = 'blocked';
    constructor(id, options) {
      super();
      window.playerStarts = (window.playerStarts ?? 0) + 1;
      window.testPlayer = this;
      this.options = options;
      this.paused = true;
      this.clock = 0;
      this.seeks = [];
      const frame = document.createElement('iframe');
      frame.title = '代替プレイヤー';
      frame.srcdoc =
        '<body style="background:#15241f;color:#e7f0e7;display:grid;place-content:center;font:16px sans-serif;text-align:center;line-height:2"><div>再生操作のテスト用プレイヤー<br>' +
        (options.time ?? (options.channel ? 'ライブ' : 'アーカイブ')) +
        '</div></body>';
      document.getElementById(id).appendChild(frame);
      setTimeout(() => this.dispatchEvent(new Event(Player.READY)), 25);
    }
    getCurrentTime() {
      return this.clock;
    }
    isPaused() {
      return this.paused;
    }
    seek(at) {
      this.clock = at;
      this.seeks.push(at);
    }
    play() {
      if (this.block) {
        this.dispatchEvent(new Event(Player.PLAYBACK_BLOCKED));
        return;
      }
      this.paused = false;
      queueMicrotask(() => this.dispatchEvent(new Event(Player.PLAYING)));
    }
  }
  window.Twitch = { Player };
}
module.exports = { playerFixture };
