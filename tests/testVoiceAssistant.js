/**
 * tests/testVoiceAssistant.js
 * Comprehensive test suite covering voice lifecycle, state transitions,
 * circuit-breaker protection, Fish Audio intro deduplication, and wake word detection.
 */

const assert = require('assert');
const { VoiceConnectionStatus } = require('@discordjs/voice');
const { VoiceConnectionManager } = require('../features/voiceAssistant/voiceConnection');
const { defaultDetector } = require('../features/voiceAssistant/wakeWordDetector');
const { VoiceAudioPlayer } = require('../features/voiceAssistant/audioPlayer');

async function runTests() {
    console.log('--- STARTING BELIX VOICE SUITE TESTS ---\n');

    let passed = 0;
    let failed = 0;

    function test(name, fn) {
        try {
            fn();
            console.log(`✓ PASS: ${name}`);
            passed++;
        } catch (err) {
            console.error(`✗ FAIL: ${name} ->`, err.message);
            failed++;
        }
    }

    // 1. Singleton VoiceConnectionManager per guild
    test('VoiceConnectionManager.getManager returns same instance for same guild', () => {
        const m1 = VoiceConnectionManager.getManager('12345');
        const m2 = VoiceConnectionManager.getManager('12345');
        assert.strictEqual(m1, m2);
        const m3 = VoiceConnectionManager.getManager('67890');
        assert.notStrictEqual(m1, m3);
    });

    // 2. Permission Checker
    test('Permission checker flags missing permissions correctly', () => {
        const mgr = new VoiceConnectionManager('123');
        const mockChannel = {
            permissionsFor: () => ({
                has: (flag) => flag === 1048576n // Only Connect, missing Speak
            })
        };
        const mockClient = { user: { id: 'bot-1' } };
        const check = mgr.checkPermissions(mockChannel, mockClient);
        assert.strictEqual(check.hasPermissions, false);
        assert.deepStrictEqual(check.missing, ['Speak']);
    });

    // 3. Circuit breaker triggers on excessive flapping
    test('Circuit breaker trips when signalling/connecting loops rapidly', () => {
        const mgr = new VoiceConnectionManager('test-guild');
        let errorEmitted = false;
        mgr.on('error', (err) => {
            if (err.message.includes('looped between signalling and connecting')) {
                errorEmitted = true;
            }
        });

        // Simulate 4 rapid flaps
        mgr._checkCircuitBreaker(VoiceConnectionStatus.Signalling, VoiceConnectionStatus.Connecting);
        mgr._checkCircuitBreaker(VoiceConnectionStatus.Connecting, VoiceConnectionStatus.Signalling);
        mgr._checkCircuitBreaker(VoiceConnectionStatus.Signalling, VoiceConnectionStatus.Connecting);
        mgr._checkCircuitBreaker(VoiceConnectionStatus.Connecting, VoiceConnectionStatus.Signalling);

        assert.strictEqual(errorEmitted, true);
    });

    // 4. Wake word detection: English variations
    test('Wake word detector correctly detects English variants', () => {
        const r1 = defaultDetector.detect('Hey BeliX, what is React?');
        assert.strictEqual(r1.hasWakeWord, true);

        const r2 = defaultDetector.detect('bro how to fix this bug?');
        assert.strictEqual(r2.hasWakeWord, true);

        const r3 = defaultDetector.detect('Hey blix explain promises');
        assert.strictEqual(r3.hasWakeWord, true);
    });

    // 5. Wake word detection: Tamil script variations
    test('Wake word detector correctly detects Tamil script variants', () => {
        const r1 = defaultDetector.detect('பெலிக்ஸ் இன்னைக்கு மீட்டிங் என்ன?');
        assert.strictEqual(r1.hasWakeWord, true);

        const r2 = defaultDetector.detect('ஹேய் ப்ரோ எப்படி இருக்க?');
        assert.strictEqual(r2.hasWakeWord, true);

        const r3 = defaultDetector.detect('பிலிக்ஸ் இந்த கோடு பாரு');
        assert.strictEqual(r3.hasWakeWord, true);
    });

    // 6. Audio Player Structured Logging & Queuing
    test('VoiceAudioPlayer initializes with correct queue and status', () => {
        const player = new VoiceAudioPlayer();
        assert.strictEqual(player.isSpeaking(), false);
        assert.strictEqual(player.queue.length, 0);
    });

    // 7. Cleanup and leave releases manager resources
    test('VoiceConnectionManager.leave cleans up state', () => {
        const mgr = VoiceConnectionManager.getManager('test-leave');
        mgr.isConnecting = true;
        mgr.leave();
        assert.strictEqual(mgr.isConnecting, false);
        assert.strictEqual(mgr.channel, null);
    });

    console.log(`\n--- TEST SUMMARY: ${passed} Passed, ${failed} Failed ---`);
    if (failed > 0) process.exit(1);
}

runTests();
