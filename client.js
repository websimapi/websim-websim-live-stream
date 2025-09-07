const videoPlayer = document.getElementById('video-player');
const startStreamBtn = document.getElementById('start-stream-btn');
const stopStreamBtn = document.getElementById('stop-stream-btn');
const statusEl = document.getElementById('status');
const usernameEl = document.getElementById('username');
const overlay = document.getElementById('overlay');
const streamOptions = document.getElementById('stream-options');
const webcamCheckbox = document.getElementById('webcam-checkbox');
const micCheckbox = document.getElementById('mic-checkbox');
const tabCheckbox = document.getElementById('tab-checkbox');
const qualityControl = document.getElementById('quality-control');
const qualitySlider = document.getElementById('quality-slider');
const qualityValue = document.getElementById('quality-value');

const room = new WebsimSocket();

let localStream;
let mediaRecorder;
let mediaSource;
let sourceBuffer;
let isBroadcasting = false;
let isReceiving = false;
let broadcasterId = null;
const chunkQueue = [];
let isAppending = false;
// A flag to ensure we don't operate on a closed stream
let streamActive = false; 
let chunkSequence = 0;
let expectedSequence = 0;
const receivedChunks = new Map();

const MIME_TYPE = 'video/webm; codecs="opus,vp8"';
const CHUNK_INTERVAL_MS = 100; // Even smaller chunks more frequently
const MAX_CHUNK_SIZE = 8192; // 8KB max per chunk

// --- Utility Functions for Base64 Conversion ---
// Remove base64 functions and replace with direct binary handling
function arrayBufferToUint8Array(buffer) {
    return new Uint8Array(buffer);
}

function uint8ArrayToArrayBuffer(uint8Array) {
    return uint8Array.buffer.slice(uint8Array.byteOffset, uint8Array.byteOffset + uint8Array.byteLength);
}

// --- Broadcaster Functions ---

const startBroadcasting = async () => {
    try {
        if (!MediaRecorder.isTypeSupported(MIME_TYPE)) {
            const errorMsg = `[BROADCASTER] Your browser does not support the required media format: ${MIME_TYPE}`;
            console.error(errorMsg);
            alert(errorMsg);
            return;
        }
        console.log('[BROADCASTER] Attempting to start broadcast...');
        const wantWebcam = webcamCheckbox.checked;
        const wantMic = micCheckbox.checked;
        const wantTab = tabCheckbox.checked;

        if (!wantWebcam && !wantMic && !wantTab) {
            alert("Please select at least one streaming source (Webcam, Microphone, or Share Tab).");
            return;
        }

        const streamsToCombine = [];
        
        if (wantTab) {
            try {
                const displayStream = await navigator.mediaDevices.getDisplayMedia({
                    video: true,
                    audio: true // User can choose to share tab audio
                });
                streamsToCombine.push(displayStream);
            } catch (e) {
                console.log("[BROADCASTER] Screen share prompt was cancelled or failed.", e);
                // Don't proceed if they intended to share but cancelled.
                 if (!wantWebcam && !wantMic) return;
            }
        }

        if (wantWebcam || wantMic) {
             try {
                const userStream = await navigator.mediaDevices.getUserMedia({
                    video: wantWebcam,
                    audio: wantMic
                });
                streamsToCombine.push(userStream);
            } catch (e) {
                console.error("[BROADCASTER] Could not get user media", e);
                 if (streamsToCombine.length === 0) {
                     statusEl.textContent = `Error: ${e.message}`;
                     return;
                 }
            }
        }
        
        if (streamsToCombine.length === 0) {
            console.log("[BROADCASTER] No streams were acquired. Aborting broadcast start.");
            return;
        }

        localStream = new MediaStream();
        streamsToCombine.forEach(stream => {
            stream.getTracks().forEach(track => {
                localStream.addTrack(track);
            });
        });
        
        // Stop stream if user stops sharing via browser UI
        const mainTrack = localStream.getVideoTracks()[0] || localStream.getAudioTracks()[0];
        if (mainTrack) {
            mainTrack.onended = () => {
                console.log("[BROADCASTER] Main stream track ended. Stopping broadcast.");
                stopBroadcasting();
            };
        }


        videoPlayer.srcObject = localStream;
        videoPlayer.muted = true; // Mute local preview
        isBroadcasting = true;

        streamOptions.classList.add('hidden');
        qualityControl.classList.add('hidden');
        startStreamBtn.classList.add('hidden');
        stopStreamBtn.classList.remove('hidden');
        statusEl.textContent = 'Status: Streaming';
        overlay.classList.add('hidden');

        // Announce broadcasting
        console.log('[BROADCASTER] Announcing stream start to room.');
        await room.updateRoomState({
            broadcaster: {
                id: room.clientId,
                username: room.peers[room.clientId].username,
                startTime: Date.now()
            },
        });
        broadcasterId = room.clientId;
        
        const bitrate = parseInt(qualitySlider.value, 10);
        console.log(`[BROADCASTER] Initializing MediaRecorder with mimeType: '${MIME_TYPE}' and bitrate: ${bitrate} bps.`);
        mediaRecorder = new MediaRecorder(localStream, { mimeType: MIME_TYPE, videoBitsPerSecond: bitrate });

        mediaRecorder.addEventListener('dataavailable', (event) => {
            if (event.data && event.data.size > 0) {
                event.data.arrayBuffer().then(buffer => {
                    if (room.peers[room.clientId] && isBroadcasting) {
                        // Split large chunks into smaller pieces
                        const uint8Array = arrayBufferToUint8Array(buffer);
                        const totalChunks = Math.ceil(uint8Array.length / MAX_CHUNK_SIZE);
                        
                        for (let i = 0; i < totalChunks; i++) {
                            const start = i * MAX_CHUNK_SIZE;
                            const end = Math.min(start + MAX_CHUNK_SIZE, uint8Array.length);
                            const chunkPart = uint8Array.slice(start, end);
                            
                            console.log(`[BROADCASTER] Sending chunk ${chunkSequence} (part ${i + 1}/${totalChunks}). Size: ${chunkPart.length} bytes`);
                            
                            room.send({ 
                                type: 'video_chunk', 
                                chunk: Array.from(chunkPart), // Convert to regular array for transmission
                                sequence: chunkSequence++,
                                partIndex: i,
                                totalParts: totalChunks,
                                timestamp: Date.now()
                            });
                        }
                    }
                });
            }
        });
        
        mediaRecorder.start(CHUNK_INTERVAL_MS); 
        console.log(`[BROADCASTER] MediaRecorder started, chunking every ${CHUNK_INTERVAL_MS}ms.`);

    } catch (err) {
        console.error('Error starting stream:', err);
        statusEl.textContent = `Error: ${err.message}`;
        stopBroadcasting();
    }
};

const stopBroadcasting = async () => {
    console.log('[BROADCASTER] Stopping broadcast.');
    if (!isBroadcasting) return;

    if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
        console.log('[BROADCASTER] MediaRecorder stopped.');
    }
    if (localStream) {
        localStream.getTracks().forEach(track => track.stop());
        console.log('[BROADCASTER] Local media tracks stopped.');
    }
    localStream = null;
    mediaRecorder = null;
    isBroadcasting = false;
    videoPlayer.srcObject = null;
    videoPlayer.src = '';
    videoPlayer.muted = true;
    
    startStreamBtn.classList.remove('hidden');
    stopStreamBtn.classList.add('hidden');
    streamOptions.classList.remove('hidden');
    qualityControl.classList.remove('hidden');
    
    // Only clear broadcaster if I am the one who was broadcasting
    if (broadcasterId === room.clientId) {
        console.log('[BROADCASTER] Clearing broadcaster status from room state.');
        await room.updateRoomState({ broadcaster: null });
        broadcasterId = null;
        updateUI();
    }
};


// --- Viewer Functions ---

const startReceiving = () => {
    console.log('[VIEWER] Attempting to start receiving stream.');
    if (isReceiving) {
        console.log('[VIEWER] Already receiving, aborting.');
        return;
    }
    isReceiving = true;
    streamActive = true; // Mark the stream as active
    
    mediaSource = new MediaSource();
    videoPlayer.src = URL.createObjectURL(mediaSource);
    videoPlayer.muted = false; // Unmute for viewers

    mediaSource.addEventListener('sourceopen', () => {
        console.log('[VIEWER] MediaSource opened.');
        try {
            sourceBuffer = mediaSource.addSourceBuffer(MIME_TYPE);
            sourceBuffer.mode = 'sequence';
            console.log(`[VIEWER] SourceBuffer created with mode: ${sourceBuffer.mode}.`);

            // Add an 'updateend' listener to process the next chunk in the queue
            sourceBuffer.addEventListener('updateend', () => {
                isAppending = false;
                processChunkQueue(); // Process next chunk
            });
            
            processChunkQueue(); // Start processing the queue
        } catch (e) {
            console.error('[VIEWER] Exception creating source buffer:', e);
            stopReceiving(); // Clean up if setup fails
        }
    });

    statusEl.textContent = `Status: Watching stream from ${room.roomState.broadcaster.username}`;
    overlay.classList.add('hidden');
    startStreamBtn.disabled = true;
    stopStreamBtn.classList.add('hidden');
    streamOptions.classList.add('hidden');
    qualityControl.classList.add('hidden');
};

const stopReceiving = () => {
    console.log('[VIEWER] Stopping receiving stream.');
    if (!isReceiving) return;
    isReceiving = false;
    streamActive = false; // Mark the stream as inactive
    
    console.log(`[VIEWER] Clearing chunk queue. Size was: ${chunkQueue.length}`);
    chunkQueue.length = 0;
    receivedChunks.clear(); // Clear received chunks map
    expectedSequence = 0; // Reset sequence

    if (mediaSource && mediaSource.readyState === 'open') {
        try {
            if (sourceBuffer && !sourceBuffer.updating) {
                 mediaSource.endOfStream();
                 console.log('[VIEWER] MediaSource stream ended.');
            }
        } catch (e) {
            console.error('[VIEWER] Error ending MediaSource stream:', e);
        }
    }
    mediaSource = null;
    sourceBuffer = null;
    videoPlayer.src = '';
    videoPlayer.load(); // Reset video element
    videoPlayer.muted = true;
    updateUI();
};

const processChunkQueue = () => {
    // Extra guard: ensure the stream is still supposed to be active
    if (!sourceBuffer || sourceBuffer.updating || chunkQueue.length === 0 || isAppending || !streamActive) {
        return;
    }

    isAppending = true;
    const chunk = chunkQueue.shift();
    try {
        sourceBuffer.appendBuffer(chunk);
    } catch (e) {
        console.error('[VIEWER] Error appending buffer:', e);
        // If append fails, reset state to allow retrying
        isAppending = false; 
        if (e.name === 'QuotaExceededError') {
             console.warn('[VIEWER] Buffer quota exceeded. This can happen if the browser buffer is full.');
             // Advanced handling could go here, e.g., clearing some buffered ranges
        }
    }
};

// --- UI and State Management ---

function updateUI() {
    console.log('UI UPDATE: Checking room state...');
    const currentBroadcaster = room.roomState.broadcaster;
    broadcasterId = currentBroadcaster ? currentBroadcaster.id : null;
    
    if (currentBroadcaster) {
        console.log(`UI UPDATE: Broadcaster found: ${currentBroadcaster.username} (${currentBroadcaster.id})`);
        if (currentBroadcaster.id === room.clientId) {
            // I am the broadcaster
            if (!isBroadcasting) {
                console.log('UI UPDATE: I should be broadcasting, but am not. Starting...');
                startBroadcasting();
            } else {
                console.log('UI UPDATE: I am correctly broadcasting.');
            }
        } else {
            // Someone else is broadcasting
            if (isBroadcasting) {
                console.log('UI UPDATE: Someone else is broadcasting, but I was too. Stopping my broadcast.');
                stopBroadcasting();
            }
            if (!isReceiving) {
                 console.log('UI UPDATE: Someone else is broadcasting and I am not watching. Starting to receive.');
                 startReceiving();
            } else {
                 console.log('UI UPDATE: I am correctly watching the stream.');
            }
        }
    } else {
        // No one is broadcasting
        console.log('UI UPDATE: No broadcaster present.');
        if (isBroadcasting) {
            console.log('UI UPDATE: I was broadcasting, but room state says no one is. Stopping.');
            stopBroadcasting();
        }
        if (isReceiving) {
            console.log('UI UPDATE: I was watching, but room state says no one is broadcasting. Stopping.');
            stopReceiving();
        }
        statusEl.textContent = 'Status: Ready to stream';
        overlay.classList.remove('hidden');
        overlay.textContent = 'No one is streaming.';
        startStreamBtn.disabled = false;
        startStreamBtn.classList.remove('hidden');
        stopStreamBtn.classList.add('hidden');
        streamOptions.classList.remove('hidden');
        qualityControl.classList.remove('hidden');
    }
}

// --- WebSim Initialization ---

async function initialize() {
    try {
        await room.initialize();
    } catch (error) {
        console.error("Failed to initialize WebSim room:", error);
        statusEl.textContent = "Error: Could not connect to streaming service. Please refresh.";
        startStreamBtn.disabled = true;
        return;
    }
    
    usernameEl.textContent = room.peers[room.clientId].username;
    statusEl.textContent = 'Status: Connected';
    console.log(`Initialized. Client ID: ${room.clientId}, Username: ${room.peers[room.clientId].username}`);
    
    // Initial UI setup
    updateUI();

    // Listen for room state changes (e.g., broadcaster joining/leaving)
    room.subscribeRoomState((state) => {
        console.log('Room state updated:', state);
        updateUI();
    });

    // Handle incoming video chunks
    room.onmessage = (event) => {
        if (event.data.type === 'video_chunk' && isReceiving && streamActive) {
            const { chunk, sequence, partIndex, totalParts, timestamp } = event.data;
            
            if (!Array.isArray(chunk) || chunk.length === 0) {
                console.warn('[VIEWER] Received chunk with invalid payload.', event.data);
                return;
            }

            try {
                // Convert array back to Uint8Array
                const uint8Array = new Uint8Array(chunk);
                console.log(`[VIEWER] Received chunk ${sequence} (part ${partIndex + 1}/${totalParts}). Size: ${uint8Array.length} bytes`);
                
                // Store chunk part
                const chunkKey = `${sequence}`;
                if (!receivedChunks.has(chunkKey)) {
                    receivedChunks.set(chunkKey, { parts: new Array(totalParts), receivedParts: 0, totalParts });
                }
                
                const chunkData = receivedChunks.get(chunkKey);
                if (!chunkData.parts[partIndex]) {
                    chunkData.parts[partIndex] = uint8Array;
                    chunkData.receivedParts++;
                }
                
                // If we have all parts, reconstruct the chunk
                if (chunkData.receivedParts === chunkData.totalParts) {
                    const totalLength = chunkData.parts.reduce((sum, part) => sum + part.length, 0);
                    const completeChunk = new Uint8Array(totalLength);
                    let offset = 0;
                    
                    for (const part of chunkData.parts) {
                        completeChunk.set(part, offset);
                        offset += part.length;
                    }
                    
                    console.log(`[VIEWER] Reconstructed complete chunk ${sequence}. Final size: ${completeChunk.length} bytes`);
                    
                    // Convert to ArrayBuffer and add to queue
                    const arrayBuffer = uint8ArrayToArrayBuffer(completeChunk);
                    chunkQueue.push(arrayBuffer);
                    receivedChunks.delete(chunkKey);
                    
                    processChunkQueue();
                }
                
                // Clean up old chunks (older than 5 seconds)
                const now = Date.now();
                for (const [key, data] of receivedChunks.entries()) {
                    if (now - timestamp > 5000) {
                        receivedChunks.delete(key);
                    }
                }
                
            } catch (e) {
                console.error('[VIEWER] Error processing chunk:', e);
            }
        }
    };
    
    startStreamBtn.onclick = startBroadcasting;
    stopStreamBtn.onclick = stopBroadcasting;

    qualitySlider.addEventListener('input', () => {
        const valueInKbps = Math.round(qualitySlider.value / 1000);
        qualityValue.textContent = `${valueInKbps} kbps`;
    });

    window.addEventListener('beforeunload', () => {
        if(isBroadcasting) {
            stopBroadcasting();
        }
    });
}

initialize();