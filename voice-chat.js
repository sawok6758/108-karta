/* 108 Karta — optional room voice chat, isolated from game logic */
(function () {
  "use strict";
  if (window.VoiceChat) return;

  const VC = {
    running: false, roomKey: "", matchKey: "", net: null, ownSeat: "", ownToken: "",
    peers: new Map(), remotePresence: {}, localStream: null,
    micOn: false, micBusy: false, failedMatchKey: "", speakerOn: true, heartbeat: null, presenceRef: null,
    presenceListener: null, ui: null, checkTimer: null, retryTimer: null, retryDelay: 3000,
    recoveryTimer: null, recoveryCount: 0, stopped: true,

    safeKey(v) { return String(v || "").replace(/[.#$\[\]\/]/g, "_"); },
    token() {
      const a = new Uint8Array(16);
      if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
      else for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256);
      return Array.from(a, x => x.toString(16).padStart(2, "0")).join("");
    },
    path() { return "rooms/" + this.roomKey + "/voice/" + this.matchKey; },
    setStatus(s) {
      if (this.ui && this.ui.status) {
        this.ui.status.textContent = s;
        this.ui.status.title = s;
        this.ui.status.setAttribute("aria-label", s);
      }
    },
    scheduleRetry() {
      if (this.retryTimer) clearTimeout(this.retryTimer);
      const delay = this.retryDelay;
      this.retryDelay = Math.min(this.retryDelay * 2, 30000);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        const room = window.Online;
        if (room && room.active && room.started && !room.spectator && !room.ended) {
          this.failedMatchKey = "";
          this.start();
        }
      }, delay);
    },
    schedulePeerRecovery() {
      if (!this.running || this.recoveryTimer || this.recoveryCount >= 3) return;
      this.recoveryCount++;
      this.setStatus("Ovoz uzildi — qayta ulanmoqda…");
      this.recoveryTimer = setTimeout(async () => {
        this.recoveryTimer = null;
        if (!this.running || !this.presenceRef) return;
        const seats = Object.keys(this.remotePresence).filter(seat => seat !== this.ownSeat && this.remotePresence[seat] && this.remotePresence[seat].token);
        this.ownToken = this.token();
        try {
          await this.presenceRef.update({ token: this.ownToken, at: Date.now() });
          seats.forEach(seat => this.closePeer(seat));
          seats.forEach(seat => this.ensurePeer(seat, this.remotePresence[seat].token).catch(() => this.setStatus("Ovoz qayta ulanmadi")));
        } catch (e) {
          this.setStatus("Ovoz serveriga qayta ulanib bo‘lmadi");
        }
      }, 1400);
    },
    ensureUI() {
      if (this.ui && this.ui.root && this.ui.root.isConnected) return;
      const top = document.querySelector("#gameApp .top-bar");
      if (!top) return;
      const root = document.createElement("div");
      root.id = "k108VoiceControls";
      root.innerHTML =
        '<button type="button" class="k108-vc-btn is-off" id="k108MicBtn" aria-pressed="false" title="Mikrofonni yoqish"><span class="k108-vc-icon">🎙</span><span class="k108-vc-label">Mikrofon</span></button>' +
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
      this.ui.mic.classList.toggle("is-off", !this.micOn);
      this.ui.speaker.classList.toggle("active", !this.speakerOn);
      this.ui.mic.setAttribute("aria-pressed", String(this.micOn));
      this.ui.speaker.setAttribute("aria-pressed", String(!this.speakerOn));
      this.ui.mic.title = this.micOn ? "Mikrofonni o‘chirish" : "Mikrofonni yoqish";
      this.ui.mic.setAttribute("aria-label", this.ui.mic.title);
      this.ui.speaker.title = this.speakerOn ? "Ovozni o‘chirish" : "Ovozni yoqish";
      this.ui.speaker.setAttribute("aria-label", this.ui.speaker.title);
      this.ui.mic.querySelector(".k108-vc-label").textContent = this.micOn ? "Mikrofon yoqilgan" : "Mikrofon";
      this.ui.speaker.querySelector("span").textContent = this.speakerOn ? "Ovoz" : "Ovoz o‘chiq";
    },
    async start() {
      const room = window.Online;
      if (this.running || !room || !room.active || !room.started || room.spectator || room.ended || !room.code || !room.matchId) return;
      this.ensureUI();
      if (this.ui) this.ui.root.style.display = "flex";
      const wantedKey = this.safeKey(room.matchId);
      if (this.failedMatchKey === wantedKey) return;
      if (!window.RTCPeerConnection) {
        this.failedMatchKey = wantedKey;
        this.setStatus("Bu brauzer ovozli chatni qo‘llamaydi");
        return;
      }
      if (!room.net || !room.net.db) {
        this.failedMatchKey = wantedKey;
        this.setStatus("Ovoz serveriga ulanib bo‘lmadi");
        this.scheduleRetry();
        return;
      }
      this.net = room.net;
      this.roomKey = this.safeKey(room.code);
      this.matchKey = wantedKey;
      this.ownSeat = String(room.seat);
      this.ownToken = this.token();
      this.stopped = false;
      this.running = true;
      this.retryDelay = 3000;
      this.setStatus(navigator.mediaDevices && navigator.mediaDevices.getUserMedia ? "Ovoz tayyor — mikrofon o‘chiq" : "Mikrofon uchun brauzer ruxsati kerak");
      try {
        const base = this.path();
        this.presenceRef = this.net.db.ref(base + "/presence/" + this.ownSeat);
        const myPresenceRef = this.presenceRef;
        myPresenceRef.onDisconnect().remove().catch(() => {});
        await myPresenceRef.set({ token: this.ownToken, at: Date.now() });
        if (!this.running) {
          try { await myPresenceRef.remove(); } catch (e) {}
          return;
        }
        this.heartbeat = setInterval(() => {
          if (this.running && this.presenceRef) this.presenceRef.update({ at: Date.now() }).catch(() => {});
        }, 5000);
        const ref = this.net.db.ref(base + "/presence");
        this.presenceListener = snap => {
          if (!this.running) return;
          const all = snap.val() || {};
          this.remotePresence = all;
          const otherSeats = Object.keys(all).filter(seat => seat !== this.ownSeat && all[seat] && all[seat].token);
          if (!otherSeats.length) this.setStatus("Siz ovozli chatdasiz — boshqa o‘yinchilar ulanishi kutilmoqda");
          else this.setStatus("O‘yinchilar topildi — ovozli aloqa ulanmoqda…");
          otherSeats.forEach(seat => {
            if (seat !== this.ownSeat && all[seat] && all[seat].token) this.ensurePeer(seat, all[seat].token).catch(() => this.setStatus("Ovoz ulanishida xatolik — internet yoki TURN sozlamasini tekshiring"));
          });
          Array.from(this.peers.keys()).forEach(seat => {
            if (!all[seat] || !all[seat].token) this.closePeer(seat);
            else if (this.peers.get(seat).remoteToken !== all[seat].token) {
              this.closePeer(seat);
              this.ensurePeer(seat, all[seat].token).catch(() => this.setStatus("Ovoz ulanishida xatolik"));
            }
          });
        };
        ref.on("value", this.presenceListener);
      } catch (e) {
        const failedKey = this.matchKey;
        this.stop();
        this.failedMatchKey = failedKey;
        this.ensureUI();
        if (this.ui) this.ui.root.style.display = "flex";
        this.setStatus("Ovoz serveriga ulanishda xato — qayta uriniladi");
        this.scheduleRetry();
      }
      if (this.running) {
        this.checkTimer = setInterval(() => {
          const live = window.Online;
          if (this.running && (!live || !live.active || !live.started || live.ended || String(live.matchId) !== String(this.matchKey))) this.stop();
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
      const configuredTurn = Array.isArray(window.K108_TURN_SERVERS) ? window.K108_TURN_SERVERS : [];
      const pc = new RTCPeerConnection({
        iceServers: [
          { urls: "stun:stun.l.google.com:19302" },
          { urls: "stun:stun1.l.google.com:19302" },
          ...configuredTurn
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
        if (s === "connected") { this.recoveryCount = 0; this.setStatus(this.micOn ? "Ovozli aloqa faol" : "Ulandi — mikrofon o‘chiq"); }
        else if (s === "failed") this.schedulePeerRecovery();
        else if (s === "disconnected") this.setStatus("Qayta ulanish kutilmoqda…");
      };
      pc.oniceconnectionstatechange = () => {
        if (entry.closed) return;
        const ice = pc.iceConnectionState;
        if (ice === "connected" || ice === "completed") this.setStatus(this.micOn ? "Ovozli aloqa faol" : "Ulandi — mikrofon o‘chiq");
        else if (ice === "checking") this.setStatus("Ovozli aloqa tekshirilmoqda…");
        else if (ice === "disconnected") this.setStatus("Ovoz uzildi — qayta ulanish kutilmoqda…");
        else if (ice === "failed") {
          this.setStatus("To‘g‘ridan-to‘g‘ri ulanish bo‘lmadi — TURN relay kerak bo‘lishi mumkin");
          this.schedulePeerRecovery();
        }
      };
      pc.onicecandidateerror = () => this.setStatus("Tarmoq ICE ulanishini blokladi — boshqa internet yoki TURN relay kerak bo‘lishi mumkin");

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
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        this.setStatus("Brauzer mikrofon ruxsatini qo‘llamaydi");
        return;
      }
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
      try { e.pc.onicecandidate = null; e.pc.ontrack = null; e.pc.onconnectionstatechange = null; e.pc.oniceconnectionstatechange = null; e.pc.close(); } catch (x) {}
      if (e.audio) { e.audio.pause(); e.audio.srcObject = null; e.audio.remove(); }
      // Pair paths are token-scoped; do not remove shared signaling while the other peer may still be reconnecting.
      this.peers.delete(String(seat));
    },
    stop() {
      if (this.stopped) return;
      this.stopped = true; this.running = false;
      if (this.heartbeat) clearInterval(this.heartbeat);
      if (this.checkTimer) clearInterval(this.checkTimer);
      if (this.retryTimer) clearTimeout(this.retryTimer);
      if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
      this.heartbeat = this.checkTimer = this.retryTimer = this.recoveryTimer = null;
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
    '#k108VoiceControls{display:none;position:relative;align-items:center;gap:5px;flex:0 1 auto;min-width:0;max-width:48%;z-index:11}' +
    '#k108VoiceControls .k108-vc-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:36px;padding:6px 9px;border-radius:11px;border:1px solid rgba(148,163,184,.42);background:linear-gradient(145deg,#263247,#111827);color:#e5edf9;font-size:11px;font-weight:800;white-space:nowrap;box-shadow:0 3px 10px rgba(0,0,0,.28);cursor:pointer;touch-action:manipulation;transition:background .16s,border-color .16s,box-shadow .16s,transform .1s}' +
    '#k108VoiceControls .k108-vc-btn:active{transform:scale(.95)}' +
    '#k108VoiceControls .k108-vc-btn:disabled{opacity:.6;cursor:wait}' +
    '#k108VoiceControls .k108-vc-btn.is-off{border-color:rgba(248,113,113,.68);background:linear-gradient(145deg,#3a2630,#1d1823);color:#ffe4e6}' +
    '#k108VoiceControls .k108-vc-btn.is-off::after{content:"×";position:absolute;top:-6px;right:-5px;width:17px;height:17px;display:flex;align-items:center;justify-content:center;border:2px solid #111827;border-radius:50%;background:#ef4444;color:#fff;font-size:15px;font-weight:900;line-height:1;box-shadow:0 1px 7px rgba(239,68,68,.55)}' +
    '#k108VoiceControls .k108-vc-btn.active{border-color:#67e8f9;background:linear-gradient(145deg,#164e63,#312e81);color:#ecfeff;box-shadow:0 0 0 1px rgba(103,232,249,.25),0 0 14px rgba(34,211,238,.45)}' +
    '#k108VoiceControls .k108-vc-btn.active::after{display:none}' +
    '#k108VoiceControls .k108-vc-status{display:none;color:#e2e8f0;font-size:10px;max-width:112px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '@media(max-width:600px){#k108VoiceControls{max-width:none;gap:5px}#k108VoiceControls .k108-vc-btn{min-height:35px;padding:6px 8px;font-size:10px}#k108VoiceControls .k108-vc-btn>span:not(.k108-vc-icon){display:none}#k108VoiceControls .k108-vc-status{display:block;position:absolute;top:calc(100% + 5px);right:0;max-width:min(68vw,260px);padding:4px 7px;border:1px solid rgba(148,163,184,.28);border-radius:7px;background:rgba(5,15,25,.94);font-size:9px;z-index:30}}' +
    '@media(min-width:601px){#k108VoiceControls .k108-vc-status{display:inline-block}}';
  document.head.appendChild(style);
  window.VoiceChat = VC;

  document.addEventListener("pagehide", () => VC.stop());
  const startHook = window.setInterval(() => {
    const room = window.Online;
    if (!VC.running && room && room.active && room.started && !room.spectator && !room.ended && VC.failedMatchKey !== VC.safeKey(room.matchId)) VC.start();
    if (VC.running && (!room || !room.active || !room.started || room.ended || String(room.matchId) !== String(VC.matchKey))) VC.stop();
  }, 1200);
  window.addEventListener("beforeunload", () => { clearInterval(startHook); VC.stop(); });
})();