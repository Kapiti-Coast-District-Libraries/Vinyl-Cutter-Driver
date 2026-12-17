/**
 * serial.js — Web Serial connection + job streaming.
 *
 * Improvements over the original driver:
 *  - chunks are split on command boundaries, so a pause/stop never lands in the
 *    middle of a "PD123,456;" command
 *  - pause really pauses and resume continues from where it stopped (the old
 *    Start-after-Pause re-sent the whole job from the beginning)
 *  - proper disconnect, and the UI is told when the cable is unplugged
 *  - optional "wait for ok" line-by-line streaming for GRBL-style G-code machines
 */

export class SerialManager {
    constructor() {
        this.supported = typeof navigator !== 'undefined' && 'serial' in navigator;
        this.port = null;
        this.writer = null;
        this.reader = null;
        this.isConnected = false;
        this.lineEnding = '\r\n';
        this.chunkSize = 1024;
        this.listeners = {};
        this._rxBuf = '';
        this._okWaiters = [];
        this._job = null;
        if (this.supported) {
            navigator.serial.addEventListener('disconnect', (e) => {
                if (this.port && e.target === this.port) this._handleLost();
            });
        }
    }

    on(evt, fn) { (this.listeners[evt] ||= []).push(fn); }
    emit(evt, ...a) { (this.listeners[evt] || []).forEach(fn => fn(...a)); }
    log(msg, type = 'info', bytes) { this.emit('log', msg, type, bytes); }

    async connect({ baudRate = 9600, flowControl = 'hardware', dtr = true, rts = true } = {}) {
        if (!this.supported) throw new Error('Web Serial is not supported in this browser');
        let port;
        try {
            port = await navigator.serial.requestPort();
        } catch (err) {
            if (err.name === 'NotFoundError') { this.log('No port selected.', 'warn'); return false; }
            throw err;
        }
        this.log(`Opening port at ${baudRate} baud…`);
        try {
            await port.open({ baudRate, dataBits: 8, stopBits: 1, parity: 'none', flowControl });
        } catch (err) {
            const msg = err.name === 'InvalidStateError' ? 'Port is already open (another tab or program is using it).' : err.message;
            this.log(`Connection failed: ${msg}`, 'error');
            throw new Error(msg);
        }
        this.port = port;
        this.writer = port.writable.getWriter();
        this.isConnected = true;
        try { await port.setSignals({ dataTerminalReady: dtr, requestToSend: rts }); } catch { /* not all adapters support it */ }
        this._readPromise = this._readLoop();
        const info = port.getInfo ? port.getInfo() : {};
        this.log(`Connected${info.usbVendorId ? ` (USB ${info.usbVendorId.toString(16)}:${(info.usbProductId || 0).toString(16)})` : ''}.`);
        this.emit('state', true);
        return true;
    }

    async _readLoop() {
        const decoder = new TextDecoder();
        while (this.port && this.port.readable && this.isConnected) {
            this.reader = this.port.readable.getReader();
            try {
                while (true) {
                    const { value, done } = await this.reader.read();
                    if (done) break;
                    const text = decoder.decode(value, { stream: true });
                    this.log(text, 'received', value);
                    this._rxBuf += text;
                    let nl;
                    while ((nl = this._rxBuf.search(/[\r\n]/)) >= 0) {
                        const line = this._rxBuf.slice(0, nl).trim();
                        this._rxBuf = this._rxBuf.slice(nl + 1);
                        if (!line) continue;
                        if (/^ok\b/i.test(line) || /^error/i.test(line)) {
                            const w = this._okWaiters.shift();
                            if (w) w(line);
                        }
                    }
                }
            } catch (err) {
                if (this.isConnected) this.log(`Read error: ${err.message}`, 'error');
            } finally {
                try { this.reader.releaseLock(); } catch { }
                this.reader = null;
            }
        }
    }

    _handleLost() {
        if (!this.isConnected) return;
        this.isConnected = false;
        this.abort();
        this.log('Cutter disconnected (cable unplugged or powered off).', 'error');
        try { this.writer && this.writer.releaseLock(); } catch { }
        this.writer = null; this.port = null;
        this.emit('state', false);
    }

    async disconnect() {
        if (!this.port) return;
        this.abort();
        this.isConnected = false;
        try { if (this.reader) await this.reader.cancel(); } catch { }
        try { await this._readPromise; } catch { }
        try { if (this.writer) { await this.writer.close().catch(() => { }); this.writer.releaseLock(); } } catch { }
        try { await this.port.close(); } catch { }
        this.port = null; this.writer = null;
        this.log('Disconnected.');
        this.emit('state', false);
    }

    async setSignals(signals) {
        if (!this.port) return;
        try { await this.port.setSignals(signals); this.log(`Signals: ${JSON.stringify(signals)}`); }
        catch (err) { this.log(`Could not set signals: ${err.message}`, 'warn'); }
    }

    async writeRaw(str, logIt = true) {
        if (!this.isConnected || !this.writer) throw new Error('Not connected');
        const bytes = new TextEncoder().encode(str);
        await this.writer.write(bytes);
        if (logIt) this.log(str.trim(), 'sent', bytes);
    }

    sendLine(str) { return this.writeRaw(str + this.lineEnding); }

    _waitOk(timeoutMs = 30000) {
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => {
                const i = this._okWaiters.indexOf(done);
                if (i >= 0) this._okWaiters.splice(i, 1);
                reject(new Error('Timed out waiting for "ok" from the machine'));
            }, timeoutMs);
            const done = (line) => { clearTimeout(t); resolve(line); };
            this._okWaiters.push(done);
        });
    }

    get busy() { return !!this._job; }
    get paused() { return !!(this._job && this._job.paused); }

    pause() { if (this._job && !this._job.paused) { this._job.paused = true; this.emit('pause', true); } }
    resume() {
        if (this._job && this._job.paused) {
            this._job.paused = false;
            const r = this._job.resumeFn; this._job.resumeFn = null;
            if (r) r();
            this.emit('pause', false);
        }
    }
    abort() {
        if (this._job) {
            this._job.aborted = true;
            const r = this._job.resumeFn; this._job.resumeFn = null;
            if (r) r();
        }
        this._okWaiters.splice(0).forEach(w => w('abort'));
    }

    /**
     * Stream a job.
     * @param text      full payload
     * @param o.protocol 'hpgl' | 'gcode'
     * @param o.waitOk  line-by-line with "ok" handshake (GRBL)
     * @param o.throttleMs delay between chunks (0 = none)
     * @param o.penUp / o.penDown commands to send on pause / resume (raw, newline added)
     * @param o.onProgress (fraction, sentBytes, totalBytes)
     * @returns 'done' | 'aborted'
     */
    async runJob(text, o = {}) {
        if (!this.isConnected) throw new Error('Not connected');
        if (this._job) throw new Error('A job is already running');
        const job = this._job = { paused: false, aborted: false, resumeFn: null };
        const enc = new TextEncoder();
        const total = enc.encode(text).byteLength;

        // command-aligned chunks
        const lines = text.split(/(?<=\n)/);
        const chunks = [];
        if (o.waitOk) chunks.push(...lines.filter(l => l.trim() && !l.trim().startsWith(';')));
        else {
            let buf = '';
            for (const l of lines) {
                if (buf.length + l.length > this.chunkSize && buf) { chunks.push(buf); buf = ''; }
                buf += l;
            }
            if (buf) chunks.push(buf);
        }
        const penIsDownAfter = (chunk, prev) => {
            let state = prev;
            if (o.protocol === 'hpgl') {
                const m = chunk.match(/P([UD])[^;]*;(?![\s\S]*P[UD])/);
                if (m) state = m[1] === 'D';
            } else {
                for (const ln of chunk.split('\n')) {
                    const t = ln.trim();
                    if (o.penDown && t === o.penDown.trim()) state = true;
                    else if (o.penUp && t === o.penUp.trim()) state = false;
                    else if (!o.penDown && /^G0\b/i.test(t)) state = false;
                    else if (!o.penDown && /^G[123]\b/i.test(t)) state = true;
                }
            }
            return state;
        };

        const mcYield = () => new Promise(r => { const mc = new MessageChannel(); mc.port1.onmessage = r; mc.port2.postMessage(null); });
        let sent = 0, penDown = false;
        try {
            for (let i = 0; i < chunks.length; i++) {
                if (job.paused && !job.aborted) {
                    if (penDown) {
                        if (o.protocol === 'hpgl') await this.writeRaw('PU;\n', true);
                        else if (o.penUp) await this.writeRaw(o.penUp + this.lineEnding, true);
                    }
                    this.log('Paused — blade lifted. The cutter will finish what is already in its buffer.', 'warn');
                    await new Promise(r => { job.resumeFn = r; });
                    if (!job.aborted) {
                        this.log('Resuming…');
                        if (penDown && o.protocol !== 'hpgl' && o.penDown) await this.writeRaw(o.penDown + this.lineEnding, true);
                    }
                }
                if (job.aborted) return 'aborted';
                const bytes = enc.encode(chunks[i]);
                await this.writer.write(bytes);
                if (o.waitOk) {
                    const res = await this._waitOk();
                    if (res === 'abort') return 'aborted';
                    if (/^error/i.test(res)) this.log(`Machine reported ${res} on: ${chunks[i].trim()}`, 'error');
                }
                sent += bytes.byteLength;
                penDown = penIsDownAfter(chunks[i], penDown);
                o.onProgress && o.onProgress(sent / total, sent, total);
                if (o.throttleMs > 0) await new Promise(r => setTimeout(r, o.throttleMs));
                else await mcYield(); // not throttled in background tabs, unlike setTimeout(0)
            }
            return job.aborted ? 'aborted' : 'done';
        } finally {
            this._job = null;
            this.emit('pause', false);
        }
    }
}
