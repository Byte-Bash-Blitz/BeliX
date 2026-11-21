/**
 * voiceConnection.js
 * Centralized, production-grade Discord Voice Connection Manager.
 * Features deep diagnostic instrumentation, gateway handshake tracking,
 * UDP discovery failure detection, infinite loop circuit breaker, and clean lifecycle management.
 */

const {
    joinVoiceChannel,
    getVoiceConnection,
    VoiceConnectionStatus,
    VoiceConnectionDisconnectReason,
    entersState
} = require('@discordjs/voice');
const { PermissionFlagsBits } = require('discord.js');
const EventEmitter = require('events');

/**
 * Global registry of active VoiceConnectionManagers per guild.
 * Guarantees exactly one active manager and connection per guild.
 * @type {Map<string, VoiceConnectionManager>}
 */
const guildConnectionManagers = new Map();

class VoiceConnectionManager extends EventEmitter {
    constructor(guildId = null) {
        super();
        this.guildId = guildId;
        this.channel = null;
        this.connection = null;
        this._joiningPromise = null;
        this._reconnectAttempts = 0;
        this._maxReconnectAttempts = 3;
        this._flapCount = 0;
        this._maxFlapCount = 4; // Circuit breaker: breaks infinite signalling <-> connecting loop
        this._lastFlapTime = 0;
        this._debugListener = null;
        this._stateChangeListener = null;
        this._errorListener = null;

        // Diagnostic packet tracking for handshake analysis
        this.diagnostic = {
            stateReceived: false,
            serverReceived: false,
            lastEndpoint: null,
            lastSessionId: null,
            lastChannelId: null,
            wsConnected: false,
            udpStarted: false,
            udpCompleted: false
        };
    }

    /**
     * Gets or creates the singleton VoiceConnectionManager for a guild.
     * @param {string} guildId
     * @returns {VoiceConnectionManager}
     */
    static getManager(guildId) {
        if (!guildConnectionManagers.has(guildId)) {
            guildConnectionManagers.set(guildId, new VoiceConnectionManager(guildId));
        }
        return guildConnectionManagers.get(guildId);
    }

    /**
     * Returns whether a connection attempt is currently in progress.
     * @returns {boolean}
     */
    get isConnecting() {
        return Boolean(this._joiningPromise);
    }

    /**
     * Checks if the bot client has required permissions in the target channel.
     * @param {import('discord.js').VoiceBasedChannel} voiceChannel
     * @param {import('discord.js').Client} client
     * @returns {{ hasPermissions: boolean, missing: string[] }}
     */
    checkPermissions(voiceChannel, client) {
        const permissions = voiceChannel.permissionsFor(client.user);
        const missing = [];

        if (!permissions || !permissions.has(PermissionFlagsBits.Connect)) {
            missing.push('Connect');
        }
        if (!permissions || !permissions.has(PermissionFlagsBits.Speak)) {
            missing.push('Speak');
        }

        return {
            hasPermissions: missing.length === 0,
            missing
        };
    }

    /**
     * Connects to a voice channel with full diagnostic handshake instrumentation.
     *
     * @param {import('discord.js').VoiceBasedChannel} voiceChannel
     * @param {number} timeoutMs Max wait time to reach Ready (default 25s)
     * @returns {Promise<import('@discordjs/voice').VoiceConnection>}
     */
    async join(voiceChannel, timeoutMs = 25000) {
        if (!voiceChannel) {
            throw new Error('[VOICE ERROR] No voice channel provided.');
        }

        console.log('[VOICE] Join requested');

        // Prevent concurrent join requests from interfering with each other
        if (this._joiningPromise) {
            console.log('[VOICE] In-flight join already in progress, awaiting existing attempt...');
            return await this._joiningPromise;
        }

        this._joiningPromise = this._executeJoin(voiceChannel, timeoutMs);

        try {
            return await this._joiningPromise;
        } finally {
            this._joiningPromise = null;
        }
    }

    /**
     * Internal join routine executing single-instance connection logic.
     * @private
     */
    async _executeJoin(voiceChannel, timeoutMs) {
        this.channel = voiceChannel;
        this.guildId = String(voiceChannel.guild.id);

        console.log('[VOICE] Existing connection checked');
        const existing = getVoiceConnection(this.guildId);
        if (existing) {
            if (existing.joinConfig.channelId === voiceChannel.id && existing.state.status === VoiceConnectionStatus.Ready) {
                console.log(`[VOICE] Reusing existing healthy Ready connection in #${voiceChannel.name}`);
                this.connection = existing;
                return existing;
            }

            console.log(`[VOICE] Cleaning up existing stale connection in guild ${this.guildId}...`);
            this._cleanupCurrentConnection();
            await new Promise(r => setTimeout(r, 500));
        }

        // Reset diagnostic state
        this.diagnostic = {
            stateReceived: false,
            serverReceived: false,
            lastEndpoint: null,
            lastSessionId: null,
            lastChannelId: null,
            wsConnected: false,
            udpStarted: false,
            udpCompleted: false
        };
        this._flapCount = 0;
        this._reconnectAttempts = 0;

        // Ensure the bot's own member object is cached so discord.js VoiceStateUpdate action
        // never discards incoming VOICE_STATE_UPDATE packets
        if (!voiceChannel.guild.members.me) {
            try {
                await voiceChannel.guild.members.fetch(voiceChannel.client.user.id);
            } catch (e) {
                // Ignore fetch errors
            }
        }

        // Wrap the guild's voiceAdapterCreator to intercept and log gateway updates
        const originalCreator = voiceChannel.guild.voiceAdapterCreator;
        const instrumentedAdapterCreator = (methods) => {
            console.log('[VOICE] Voice adapter initialized');
            console.log('[VOICE] Waiting for VOICE_STATE_UPDATE');
            console.log('[VOICE] Waiting for VOICE_SERVER_UPDATE');

            const wrappedMethods = {
                onVoiceServerUpdate: (data) => {
                    this.diagnostic.serverReceived = true;
                    this.diagnostic.lastEndpoint = data?.endpoint || null;
                    console.log(`[VOICE] VOICE_SERVER_UPDATE received (endpoint: ${data?.endpoint || 'none'})`);
                    methods.onVoiceServerUpdate(data);
                },
                onVoiceStateUpdate: (data) => {
                    this.diagnostic.stateReceived = true;
                    this.diagnostic.lastSessionId = data?.session_id || null;
                    this.diagnostic.lastChannelId = data?.channel_id || null;
                    console.log(`[VOICE] VOICE_STATE_UPDATE received (channel_id: ${data?.channel_id || 'none'}, session_id: ${data?.session_id ? 'yes' : 'no'})`);
                    methods.onVoiceStateUpdate(data);
                },
                destroy: () => {
                    methods.destroy();
                }
            };

            const adapter = originalCreator(wrappedMethods);
            return {
                sendPayload: (payload) => {
                    const channelId = payload.d?.channel_id;
                    console.log(`[VOICE] Gateway payload dispatched: op ${payload.op} (target channel: ${channelId || 'null/disconnect'})`);
                    return adapter.sendPayload(payload);
                },
                destroy: () => {
                    adapter.destroy();
                }
            };
        };

        try {
            this.connection = joinVoiceChannel({
                channelId: String(voiceChannel.id),
                guildId: String(this.guildId),
                adapterCreator: instrumentedAdapterCreator,
                selfDeaf: false,
                selfMute: false,
                debug: true // Enables internal debug messages from @discordjs/voice
            });

            this._attachLifecycleHandlers();

            // Wait up to timeoutMs for connection to reach Ready
            await this.waitForReady(timeoutMs);
            return this.connection;
        } catch (error) {
            console.error(`[VOICE ERROR] Failed to connect to #${voiceChannel.name}:`, error.message);
            this.leave();
            throw error;
        }
    }

    /**
     * Waits for connection to reach VoiceConnectionStatus.Ready with detailed diagnostic timeout errors.
     * @param {number} timeoutMs
     * @returns {Promise<import('@discordjs/voice').VoiceConnection>}
     */
    waitForReady(timeoutMs = 25000) {
        if (this.connection && this.connection.state.status === VoiceConnectionStatus.Ready) {
            return Promise.resolve(this.connection);
        }

        return new Promise((resolve, reject) => {
            let timer = null;

            const onReady = () => {
                cleanup();
                resolve(this.connection);
            };

            const onError = (err) => {
                cleanup();
                reject(err);
            };

            const cleanup = () => {
                if (timer) clearTimeout(timer);
                this.off('ready', onReady);
                this.off('error', onError);
            };

            timer = setTimeout(() => {
                cleanup();
                const state = this.connection ? this.connection.state.status : 'disconnected';

                // Diagnostic diagnosis when timeout occurs
                let diagnosticDiagnosis = '';
                if (!this.diagnostic.stateReceived && !this.diagnostic.serverReceived) {
                    diagnosticDiagnosis = 'Neither VOICE_STATE_UPDATE nor VOICE_SERVER_UPDATE was received from Discord gateway. Check GuildVoiceStates intent and channel permissions.';
                } else if (this.diagnostic.stateReceived && !this.diagnostic.serverReceived) {
                    diagnosticDiagnosis = `VOICE_STATE_UPDATE received (channel: ${this.diagnostic.lastChannelId}), but Discord gateway never sent VOICE_SERVER_UPDATE. Voice server allocation failed.`;
                } else if (!this.diagnostic.stateReceived && this.diagnostic.serverReceived) {
                    diagnosticDiagnosis = `VOICE_SERVER_UPDATE received (endpoint: ${this.diagnostic.lastEndpoint}), but VOICE_STATE_UPDATE was never received.`;
                } else {
                    diagnosticDiagnosis = `Both gateway packets received (endpoint: ${this.diagnostic.lastEndpoint}), but connection stalled in ${state}. UDP or WebSockets may be blocked by host environment.`;
                }

                reject(new Error(`Voice connection timed out after ${timeoutMs / 1000}s (Current state: ${state}). Diagnosis: ${diagnosticDiagnosis}`));
            }, timeoutMs);

            this.once('ready', onReady);
            this.once('error', onError);
        });
    }

    /**
     * Attaches lifecycle, debug, error, and circuit-breaker event handlers.
     * @private
     */
    _attachLifecycleHandlers() {
        if (!this.connection) return;

        this._detachLifecycleHandlers();

        this._stateChangeListener = (oldState, newState) => {
            if (oldState.status === newState.status) return;

            switch (newState.status) {
                case VoiceConnectionStatus.Signalling:
                    console.log('[VOICE] Signalling...');
                    this._checkCircuitBreaker(oldState.status, newState.status);
                    break;
                case VoiceConnectionStatus.Connecting:
                    console.log('[VOICE] Connecting...');
                    this._checkCircuitBreaker(oldState.status, newState.status);
                    break;
                case VoiceConnectionStatus.Ready:
                    this._flapCount = 0;
                    this._reconnectAttempts = 0;
                    console.log('[VOICE] Voice connection READY');
                    this.emit('ready', this.connection);
                    break;
                case VoiceConnectionStatus.Disconnected:
                    console.log(`[VOICE] Disconnected... (Reason: ${newState.reason})`);
                    this._handleDisconnectedState(oldState, newState);
                    break;
                case VoiceConnectionStatus.Destroyed:
                    console.log('[VOICE] Connection destroyed');
                    this.emit('destroyed');
                    break;
            }
        };

        this._debugListener = (message) => {
            if (!message) return;

            if (message.includes('WS') && message.includes('opened')) {
                this.diagnostic.wsConnected = true;
                console.log('[VOICE] Voice WebSocket connected');
            } else if (message.includes('Connecting to voice endpoint') || message.includes('Opening websocket')) {
                console.log('[VOICE] Voice WebSocket connecting');
            } else if (message.includes('Performing IP discovery') || message.includes('performIPDiscovery')) {
                this.diagnostic.udpStarted = true;
                console.log('[VOICE] UDP discovery started');
            } else if (message.includes('UDP') && (message.includes('discovered') || message.includes('discovery completed') || message.includes('selected protocol'))) {
                this.diagnostic.udpCompleted = true;
                console.log('[VOICE] UDP discovery completed');
            } else if (message.includes('Cannot perform IP discovery') || message.includes('failed to perform IP discovery')) {
                console.error('[VOICE ERROR] UDP discovery failed:', message);
            } else if (message.includes('close') || message.includes('error')) {
                if (!message.includes('socket closed') && !message.includes('destroyed')) {
                    console.warn(`[VOICE DEBUG] ${message}`);
                }
            }
        };

        this._errorListener = (error) => {
            if (error.message && error.message.includes('Cannot perform IP discovery - socket closed')) {
                return;
            }
            console.error('[VOICE ERROR] Actual error details:', error.message);
            this.emit('error', error);
        };

        this.connection.on('stateChange', this._stateChangeListener);
        this.connection.on('debug', this._debugListener);
        this.connection.on('error', this._errorListener);
    }

    /**
     * Circuit Breaker: Detects infinite signalling <-> connecting loops (e.g. blocked UDP on cloud hosts).
     * @private
     */
    _checkCircuitBreaker(oldStatus, newStatus) {
        const isFlap = (oldStatus === VoiceConnectionStatus.Connecting && newStatus === VoiceConnectionStatus.Signalling) ||
                       (oldStatus === VoiceConnectionStatus.Signalling && newStatus === VoiceConnectionStatus.Connecting);

        const now = Date.now();
        if (isFlap) {
            if (now - this._lastFlapTime < 8000) {
                this._flapCount++;
            } else {
                this._flapCount = 1;
            }
            this._lastFlapTime = now;

            if (this._flapCount >= this._maxFlapCount) {
                const isRender = Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID);
                const errMsg = isRender
                    ? 'Voice connection looped between signalling and connecting. UDP audio packets are restricted on Render Web Services. Run BeliX locally with "npm start" for live microphone audio.'
                    : 'Voice connection looped between signalling and connecting. Discord voice UDP discovery or WebRTC handshake failed to complete.';

                console.error(`[VOICE ERROR] Circuit breaker triggered: ${errMsg}`);
                this.emit('error', new Error(errMsg));
                this.leave();
            }
        }
    }

    /**
     * Handles unexpected disconnections with exponential backoff.
     * @private
     */
    async _handleDisconnectedState(oldState, newState) {
        if (oldState.status !== VoiceConnectionStatus.Ready && oldState.status !== VoiceConnectionStatus.Connecting) {
            return;
        }

        if (newState.reason === VoiceConnectionDisconnectReason.WebSocketClose && newState.closeCode === 4014) {
            try {
                await entersState(this.connection, VoiceConnectionStatus.Connecting, 4000);
            } catch {
                console.log('[VOICE] Disconnected (Code 4014): Channel deleted or bot removed.');
                this.leave();
            }
            return;
        }

        if (this._reconnectAttempts < this._maxReconnectAttempts) {
            this._reconnectAttempts++;
            const backoffMs = Math.min(1000 * Math.pow(2, this._reconnectAttempts - 1), 6000);
            console.log(`[VOICE] Reconnecting... (Attempt ${this._reconnectAttempts}/${this._maxReconnectAttempts} in ${backoffMs}ms)`);

            await new Promise(r => setTimeout(r, backoffMs));

            if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
                try {
                    this.connection.rejoin();
                } catch (err) {
                    console.error('[VOICE ERROR] Rejoin failed:', err.message);
                    this.leave();
                }
            }
        } else {
            console.error('[VOICE ERROR] Maximum reconnection attempts reached. Releasing voice session.');
            this.leave();
        }
    }

    /**
     * Detaches all event listeners from the current connection.
     * @private
     */
    _detachLifecycleHandlers() {
        if (!this.connection) return;

        if (this._stateChangeListener) {
            this.connection.off('stateChange', this._stateChangeListener);
            this._stateChangeListener = null;
        }
        if (this._debugListener) {
            this.connection.off('debug', this._debugListener);
            this._debugListener = null;
        }
        if (this._errorListener) {
            this.connection.off('error', this._errorListener);
            this._errorListener = null;
        }
    }

    /**
     * Cleans up the current connection instance safely.
     * @private
     */
    _cleanupCurrentConnection() {
        this._detachLifecycleHandlers();
        if (this.connection) {
            try {
                if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
                    this.connection.destroy();
                }
            } catch (e) {
                // Ignore teardown errors
            }
            this.connection = null;
        }
    }

    /**
     * Disconnects from the voice channel, removes listeners, and cleans up resources.
     */
    leave() {
        this._joiningPromise = null;
        this._cleanupCurrentConnection();
        this.channel = null;
        if (this.guildId) {
            guildConnectionManagers.delete(this.guildId);
        }
    }

    /**
     * Returns detailed status of the connection.
     * @returns {object}
     */
    getStatus() {
        if (!this.connection) {
            return {
                isConnected: false,
                status: 'disconnected',
                channelId: null,
                channelName: null
            };
        }

        return {
            isConnected: this.connection.state.status === VoiceConnectionStatus.Ready,
            status: this.connection.state.status,
            channelId: this.channel?.id || null,
            channelName: this.channel?.name || null,
            ping: this.connection.ping?.ws || null
        };
    }
}

module.exports = {
    VoiceConnectionManager,
    guildConnectionManagers
};
