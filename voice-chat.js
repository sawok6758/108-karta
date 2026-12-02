/* 108 Karta — optional room voice chat, isolated from game logic */
(function () {
  "use strict";
  if (window.VoiceChat) return;

  const VC = {
    running: false, roomKey: "", matchKey: "", net: null, ownSeat: "", ownToken: "",
    peers: new Map(), remotePresence: {}, localStream: null,
    micOn: false, micBusy: false, failedMatchKey: "", speakerOn: true, heartbeat: null, presenceRef: null,
    presenceListener: null, ui: null, checkTimer: null, stopped: true,

    safeKey(v) { return String(v || "").replace(/[.#$\[\]\/]/g, "_"); },
    token() {
      const a = new Uint8Array(16);
      if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
      else for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
      return Array.from(a, x => x.toString(16).padStart(2, "0")).join("");
    },
    path() { return "rooms/" + this.roomKey + "/voice/" + this.matchKey; },
    setStatus(s) { if (this.ui && this.ui.status) this.ui.status.textContent = s; },
    ensureUI() {
      if (this.ui && this.ui.root && this.ui.root.isConnected) return;
      const top = document.querySelector("#gameApp .top-bar");
      if (!top) return;
      const root = document.createElement("div");
      root.id = "k108VoiceControls";
      root.innerHTML =
        '<button type="button" class="k108-vc-btn" id="k108MicBtn" aria-pressed="false" title="Mikrofonni yoqish">🎙 <span>Mikrofon</span></button>' +
        '<button type="button" class="k108-vc-btn" id="k108SpeakerBtn" aria-pressed="true" title="Ovozni o‘chirish">🔊 <span>Ovoz</span></button>' +
        '<span class="k108-vc-status" id="k108VoiceStatus" aria-live="polite">Ovoz o‘chiq</span>';
      top.appendChild(root);
      this.ui = { root, mic: root.querySelector("#k108MicBtn"), speaker: root.querySelector("#k108SpeakerBtn"), status: root.querySelector("#k108VoiceStatus") };
      this.ui.mic.addEventListener("click", () => this.toggleMic());
      this.ui.speaker.addEventListener("click", () => this.toggleSpeaker());
      this.applyUI();
    },
    applyUI() {
      if (!this.ui) return;
      this.ui.mic.disabled = this.micBusy;
      this.ui.mic.classList.toggle("active", this.micOn);
      this.ui.speaker.classList.toggle("active", !this.speakerOn);
      this.ui.mic.setAttribute("aria-pressed", String(this.micOn));
      this.ui.speaker.setAttribute("aria-pressed", String(!this.speakerOn));
      this.ui.mic.title = this.micOn ? "Mikrofonni o‘chirish" : "Mikrofonni yoqish";
      this.ui.mic.setAttribute("aria-label", this.ui.mic.title);
      this.ui.speaker.title = this.speakerOn ? "Ovozni o‘chirish" : "Ovozni yoqish";
      this.ui.speaker.setAttribute("aria-label", this.ui.speaker.title);
      this.ui.mic.querySelector("span").textContent = this.micOn ? "Mikrofon yoqilgan" : "Mikrofon";
      this.ui.speaker.querySelector("span").textContent = this.speakerOn ? "Ovoz" : "Ovoz o‘chiq";
    },
    async start() {
      if (this.running || this.failedMatchKey === this.safeKey(Online.matchId) || !window.RTCPeerConnection || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
      if (typeof Online === "undefined" || !Online.active || !Online.started || Online.spectator || Online.ended || !Online.net || !Online.code || !Online.matchId) return;
      this.net = Online.net;
      this.roomKey = this.safeKey(Online.code);
      this.matchKey = this.safeKey(Online.matchId);
      this.ownSeat = String(Online.seat);
      this.ownToken = this.token();
      this.stopped = false;
      this.running = true;
      this.ensureUI();
      if (this.ui) this.ui.root.style.display = "flex";
      this.setStatus("Ovoz tayyor — mikrofon o‘chiq");
      try {
        const base = this.path();
        this.presenceRef = this.net.db.ref(base + "/presence/" + this.ownSeat);
        this.presenceRef.onDisconnect().remove().catch(() => {});
        await this.presenceRef.set({ token: this.ownToken, at: Date.now() });
        if (!this.running) return;
        this.heartbeat = setInterval(() => {
          if (this.running && this.presenceRef) this.presenceRef.update({ at: Date.now() }).catch(() => {});
        }, 5000);
        const ref = this.net.db.ref(base + "/presence");
        this.presenceListener = snap => {
          if (!this.running) return;
          const all = snap.val() || {};
          this.remotePresence = all;
          Object.keys(all).forEach(seat => {
            if (seat !== this.ownSeat && all[seat] && all[seat].token) this.ensurePeer(seat, all[seat].token).catch(() => {});
          });
          Array.from(this.peers.keys()).forEach(seat => {
            if (!all[seat] || !all[seat].token) this.closePeer(seat);
            else if (this.peers.get(seat).remoteToken !== all[seat].token) {
              this.closePeer(seat);
              this.ensurePeer(seat, all[seat].token).catch(() => {});
            }
          });
        };
        ref.on("value", this.presenceListener);
      } catch (e) {
        this.failedMatchKey = this.matchKey;
        this.setStatus("Ovozli aloqa ulanmayapti");
        this.stop();
      }
      if (this.running) {
        this.checkTimer = setInterval(() => {
          if (this.running && (!Online.active || !Online.started || Online.ended || String(Online.matchId) !== String(this.matchKey))) this.stop();
        }, 1500);
      }
    },
    async ensurePeer(remoteSeat, remoteToken) {
      if (!this.running || String(remoteSeat) === this.ownSeat) return;
      const localNum = Number(this.ownSeat), remoteNum = Number(remoteSeat);
      if (!Number.isInteger(localNum) || !Number.isInteger(remoteNum)) return;
      const low = Math.min(localNum, remoteNum), high = Math.max(localNum, remoteNum);
      const lowToken = localNum < remoteNum ? this.ownToken : remoteToken;
      const highToken = localNum < remoteNum ? remoteToken : this.ownToken;
      const sessionKey = lowToken + "_" + highToken;
      const old = this.peers.get(String(remoteSeat));
      if (old && old.sessionKey === sessionKey) return;
      if (old) this.closePeer(remoteSeat);

      const pairPath = this.path() + "/pairs/" + low + "_" + high + "/" + sessionKey;
      const pairRef = this.net.db.ref(pairPath);
      const pc = new RTCPeerConnection({
        iceServers: [
          { urls: "stun:stun.l.google.com:19302" },
          { urls: "stun:stun1.l.google.com:19302" }
        ]
      });
      const entry = {
        pc, pairRef, sessionKey, remoteToken, remoteSeat: String(remoteSeat),
        remoteSide: localNum < remoteNum ? "B" : "A",
        localSide: localNum < remoteNum ? "A" : "B",
        candidateQueue: [], listeners: [], audio: null, closed: false
      };
      this.peers.set(String(remoteSeat), entry);
      const transceiver = pc.addTransceiver("audio", { direction: "sendrecv" });
      if (this.localStream) {
        const track = this.localStream.getAudioTracks()[0];
        if (track) await transceiver.sender.replaceTrack(track);
      }
      pc.onicecandidate = ev => {
        if (ev.candidate && !entry.closed) pairRef.child("cand" + entry.localSide).push(ev.candidate.toJSON()).catch(() => {});
      };
      pc.ontrack = ev => {
        if (entry.closed) return;
        if (!entry.audio) {
          const audio = document.createElement("audio");
          audio.autoplay = true; audio.playsInline = true;
          audio.dataset.k108VoiceSeat = String(remoteSeat);
          audio.muted = !this.speakerOn;
          document.body.appendChild(audio);
          entry.audio = audio;
        }
        entry.audio.srcObject = ev.streams && ev.streams[0] ? ev.streams[0] : new MediaStream([ev.track]);
        entry.audio.play().catch(() => this.setStatus("Ovoz chiqishi uchun ekranga teging"));
      };
      pc.onconnectionstatechange = () => {
        if (entry.closed) return;
        const s = pc.connectionState;
        if (s === "connected") this.setStatus(this.micOn ? "Ovozli aloqa faol" : "Ulandi — mikrofon o‘chiq");
        else if (s === "failed") this.setStatus("Ulanish muvaffaqiyatsiz — tarmoq cheklovi bo‘lishi mumkin");
        else if (s === "disconnected") this.setStatus("Qayta ulanish kutilmoqda…");
      };

      const remoteCandidates = pairRef.child("cand" + entry.remoteSide);
      const candCb = snap => {
        const v = snap.val();
        if (!v || entry.closed) return;
        const candidate = new RTCIceCandidate(v);
        if (pc.remoteDescription) pc.addIceCandidate(candidate).catch(() => {});
        else entry.candidateQueue.push(candidate);
      };
      remoteCandidates.on("child_added", candCb);
      entry.listeners.push(() => remoteCandidates.off("child_added", candCb));

      if (localNum < remoteNum) {
        const offerSnap = await pairRef.child("offer").once("value");
        if (offerSnap.exists() || entry.closed) {
          this.setStatus("Ovozli aloqa qayta ulanishini kutmoqda…");
          return;
        }
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        await pairRef.child("offer").set({ type: offer.type, sdp: offer.sdp });
        const answerCb = snap => {
          if (snap.exists() && !entry.closed && !pc.currentRemoteDescription) {
            pc.setRemoteDescription(new RTCSessionDescription(snap.val())).then(() => this.flushCandidates(entry)).catch(() => {});
          }
        };
        pairRef.child("answer").on("value", answerCb);
        entry.listeners.push(() => pairRef.child("answer").off("value", answerCb));
      } else {
        const offerCb = snap => {
          if (!snap.exists() || entry.closed || pc.currentRemoteDescription) return;
          pc.setRemoteDescription(new RTCSessionDescription(snap.val())).then(async () => {
            await this.flushCandidates(entry);
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await pairRef.child("answer").set({ type: answer.type, sdp: answer.sdp });
          }).catch(() => this.setStatus("Ovozli aloqa ulanishida xatolik"));
        };
        pairRef.child("offer").on("value", offerCb);
        entry.listeners.push(() => pairRef.child("offer").off("value", offerCb));
      }
    },
    async flushCandidates(entry) {
      if (!entry || !entry.pc.remoteDescription) return;
      const q = entry.candidateQueue.splice(0);
      for (const c of q) { try { await entry.pc.addIceCandidate(c); } catch (e) {} }
    },
    async toggleMic() {
      if (!this.running || this.micBusy) return;
      if (this.micOn) {
        this.micOn = false;
        if (this.localStream) { this.localStream.getTracks().forEach(t => t.stop()); this.localStream = null; }
        for (const e of this.peers.values()) {
          const tr = e.pc.getTransceivers().find(x => x.receiver && x.receiver.track && x.receiver.track.kind === "audio");
          if (tr) tr.sender.replaceTrack(null).catch(() => {});
        }
        this.applyUI(); this.setStatus("Mikrofon o‘chiq"); return;
      }
      this.micBusy = true;
      if (this.ui) this.ui.mic.disabled = true;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false
        });
        if (!this.running) { stream.getTracks().forEach(t => t.stop()); return; }
        this.localStream = stream;
        const track = stream.getAudioTracks()[0];
        for (const e of this.peers.values()) {
          const tr = e.pc.getTransceivers().find(x => x.receiver && x.receiver.track && x.receiver.track.kind === "audio");
          if (tr) await tr.sender.replaceTrack(track);
        }
        this.micOn = true;
        for (const e of this.peers.values()) if (e.audio && this.speakerOn) e.audio.play().catch(() => {});
        this.setStatus("Mikrofon yoqilgan");
      } catch (e) {
        this.micOn = false;
        if (this.localStream) this.localStream.getTracks().forEach(t => t.stop());
        this.localStream = null;
        this.setStatus(e && e.name === "NotAllowedError" ? "Mikrofon ruxsati berilmadi" : "Mikrofonni ishga tushirib bo‘lmadi");
      } finally {
        this.micBusy = false; this.applyUI();
      }
    },
    toggleSpeaker() {
      this.speakerOn = !this.speakerOn;
      for (const e of this.peers.values()) if (e.audio) {
        e.audio.muted = !this.speakerOn;
        if (this.speakerOn) e.audio.play().catch(() => {});
      }
      this.applyUI();
      this.setStatus(this.speakerOn ? "Ovoz yoqildi" : "Boshqalarning ovozi o‘chirildi");
    },
    closePeer(seat) {
      const e = this.peers.get(String(seat));
      if (!e) return;
      e.closed = true;
      e.listeners.forEach(fn => { try { fn(); } catch (x) {} });
      try { e.pc.onicecandidate = null; e.pc.ontrack = null; e.pc.close(); } catch (x) {}
      if (e.audio) { e.audio.pause(); e.audio.srcObject = null; e.audio.remove(); }
      try { e.pairRef.remove().catch(() => {}); } catch (x) {}
      this.peers.delete(String(seat));
    },
    stop() {
      if (this.stopped) return;
      this.stopped = true; this.running = false;
      if (this.heartbeat) clearInterval(this.heartbeat);
      if (this.checkTimer) clearInterval(this.checkTimer);
      this.heartbeat = this.checkTimer = null;
      if (this.presenceRef) {
        try { this.presenceRef.onDisconnect().cancel().catch(() => {}); this.presenceRef.remove().catch(() => {}); } catch (e) {}
      }
      Array.from(this.peers.keys()).forEach(k => this.closePeer(k));
      if (this.localStream) this.localStream.getTracks().forEach(t => t.stop());
      this.localStream = null; this.micOn = false; this.micBusy = false; this.remotePresence = {};
      this.applyUI(); this.setStatus("Ovozli aloqa to‘xtatildi");
      if (this.ui) this.ui.root.style.display = "none";
      if (this.presenceRef && this.presenceListener) {
        try { this.net.db.ref(this.path() + "/presence").off("value", this.presenceListener); } catch (e) {}
      }
      this.presenceRef = null; this.presenceListener = null;
    }
  };

  const style = document.createElement("style");
  style.id = "k108VoiceStyles";
  style.textContent =
    '#k108VoiceControls{display:none;align-items:center;gap:5px;flex:0 1 auto;min-width:0;max-width:48%;z-index:11}' +
    '#k108VoiceControls .k108-vc-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:34px;padding:6px 9px;border-radius:11px;border:1px solid rgba(245,200,76,.38);background:linear-gradient(145deg,rgba(10,48,31,.96),rgba(4,24,16,.96));color:#f8e7b0;font-size:11px;font-weight:800;white-space:nowrap;box-shadow:0 3px 10px rgba(0,0,0,.22);cursor:pointer;touch-action:manipulation}' +
    '#k108VoiceControls .k108-vc-btn:active{transform:scale(.96)}' +
    '#k108VoiceControls .k108-vc-btn:disabled{opacity:.6;cursor:wait}' +
    '#k108VoiceControls .k108-vc-btn.active{border-color:#f5c84c;background:linear-gradient(145deg,#315a2c,#173b25);color:#ffe28a}' +
    '#k108VoiceControls .k108-vc-status{display:none;color:#d8e8d7;font-size:10px;max-width:112px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '@media(max-width:600px){#k108VoiceControls{max-width:none;gap:4px}#k108VoiceControls .k108-vc-btn{min-height:33px;padding:6px 7px;font-size:10px}#k108VoiceControls .k108-vc-btn span{display:none}}' +
    '@media(min-width:601px){#k108VoiceControls .k108-vc-status{display:inline-block}}';
  document.head.appendChild(style);
  window.VoiceChat = VC;

  document.addEventListener("pagehide", () => VC.stop());
  const startHook = window.setInterval(() => {
    if (!VC.running && typeof Online !== "undefined" && Online.active && Online.started && !Online.spectator && !Online.ended && VC.failedMatchKey !== VC.safeKey(Online.matchId)) VC.start();
    if (VC.running && (!Online.active || !Online.started || Online.ended || String(Online.matchId) !== String(VC.matchKey))) VC.stop();
  }, 1200);
  window.addEventListener("beforeunload", () => { clearInterval(startHook); VC.stop(); });
})();