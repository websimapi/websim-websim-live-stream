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

const MIME_TYPE = 'video/webm; codecs="opus,vp8"';

// --- Helper: Robust ArrayBuffer to Base64 conversion ---
function arrayBufferToBase64(buffer) {
    return new Promise((resolve, reject) => {
        const blob = new Blob([buffer], { type: MIME_TYPE });
        const reader = new FileReader();
        reader.onload = () => {
            // result is a data URL like "data:video/webm;base64,..."
            // We only want the base64 part after the comma.
            const dataUrl = reader.result;
            const base64String = dataUrl.split(',')[1];
            resolve(base64String);
        };
        reader.onerror = (error) => reject(error);
        reader.readAsDataURL(blob);
    });
}

// --- Broadcaster Functions ---

const startBroadcasting = async () => {
    try {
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
        const videoTrack = localStream.getVideoTracks()[0];
        if (videoTrack) {
            videoTrack.addEventListener('ended', stopBroadcasting);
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
            // Clear any old chunk data
            first_chunk: null 
        });
        broadcasterId = room.clientId;
        
        const bitrate = parseInt(qualitySlider.value, 10);
        console.log(`[BROADCASTER] Initializing MediaRecorder with mimeType: '${MIME_TYPE}' and bitrate: ${bitrate} bps.`);
        mediaRecorder = new MediaRecorder(localStream, { mimeType: MIME_TYPE, videoBitsPerSecond: bitrate });

        mediaRecorder.addEventListener('dataavailable', (event) => {
            if (event.data && event.data.size > 0) {
                event.data.arrayBuffer().then(buffer => {
                    if (room.peers[room.clientId] && isBroadcasting) { // check if still connected
                        arrayBufferToBase64(buffer).then(base64Chunk => {
                            console.log(`[BROADCASTER] Sending chunk, original size: ${buffer.byteLength}, base64 size: ${base64Chunk.length}`);
                            room.send({ type: 'video_chunk', payload: base64Chunk });
                        }).catch(err => {
                            console.error("[BROADCASTER] Error converting buffer to base64:", err);
                        });
                    }
                });
            }
        });
        
        mediaRecorder.start(1000); // chunk every 1 second
        console.log('[BROADCASTER] MediaRecorder started, chunking every 1000ms.');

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
        await room.updateRoomState({ broadcaster: null, first_chunk: null });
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
                // console.log('[VIEWER] SourceBuffer update ended. Buffered time:', sourceBuffer.buffered.length ? sourceBuffer.buffered.end(0) : '0');
                processChunkQueue(); // Process next chunk
            });

            // The 'first_chunk' logic is removed from here as it was problematic.
            // This means joining mid-stream is currently broken.
            // A robust solution would involve requesting the init segment from the broadcaster.
            
            processChunkQueue(); // Start processing the queue
        } catch (e) {
            console.error('[VIEWER] Exception creating source buffer:', e);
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
    
    console.log(`[VIEWER] Clearing chunk queue. Size was: ${chunkQueue.length}`);
    chunkQueue.length = 0; // Clear the queue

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
    if (!sourceBuffer || sourceBuffer.updating || chunkQueue.length === 0 || isAppending) {
        return;
    }

    isAppending = true;
    const chunk = chunkQueue.shift();
    try {
        // console.log(`[VIEWER] Appending buffer of size ${chunk.byteLength}. Queue size: ${chunkQueue.length}`);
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
    await room.initialize();
    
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
        if (event.data.type === 'video_chunk' && isReceiving) {
            let base64Chunk = event.data.payload;

            if (typeof base64Chunk === 'string' && base64Chunk.length > 0) {
                try {
                    // Decode Base64 string back to an ArrayBuffer.
                    const binaryString = atob(base64Chunk);
                    const len = binaryString.length;
                    const bytes = new Uint8Array(len);
                    for (let i = 0; i < len; i++) {
                        bytes[i] = binaryString.charCodeAt(i);
                    }
                    const chunkData = bytes.buffer;

                    if (chunkData.byteLength > 0) {
                        // console.log(`[VIEWER] Received and decoded chunk of size ${chunkData.byteLength}`);
                        chunkQueue.push(chunkData);
                        processChunkQueue();
                    } else {
                        console.warn('[VIEWER] Decoded chunk has zero byteLength.');
                    }
                } catch (e) {
                    console.error('[VIEWER] Error decoding base64 chunk:', e);
                    // Log the problematic payload for debugging, but truncate it to avoid flooding the console.
                    console.error('[VIEWER] Problematic payload (first 100 chars):', base64Chunk.substring(0, 100));
                }
            } else {
                 console.warn('[VIEWER] Received a video chunk with an invalid or empty payload.', event.data.payload);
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