const videoPlayer = document.getElementById('video-player');
const startStreamBtn = document.getElementById('start-stream-btn');
const stopStreamBtn = document.getElementById('stop-stream-btn');
const statusEl = document.getElementById('status');
const usernameEl = document.getElementById('username');
const overlay = document.getElementById('overlay');

const room = new WebsimSocket();

let localStream;
let mediaRecorder;
let mediaSource;
let sourceBuffer;
let isBroadcasting = false;
let isReceiving = false;
let broadcasterId = null;

const MIME_TYPE = 'video/webm; codecs="opus,vp8"';

// --- Broadcaster Functions ---

const startBroadcasting = async () => {
    try {
        localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        videoPlayer.srcObject = localStream;
        videoPlayer.muted = true; // Mute local preview
        isBroadcasting = true;

        startStreamBtn.classList.add('hidden');
        stopStreamBtn.classList.remove('hidden');
        statusEl.textContent = 'Status: Streaming';
        overlay.classList.add('hidden');

        // Announce broadcasting
        await room.updateRoomState({
            broadcaster: {
                id: room.clientId,
                username: room.peers[room.clientId].username,
                startTime: Date.now()
            }
        });
        broadcasterId = room.clientId;

        mediaRecorder = new MediaRecorder(localStream, { mimeType: MIME_TYPE });

        mediaRecorder.ondataavailable = (event) => {
            if (event.data && event.data.size > 0) {
                event.data.arrayBuffer().then(buffer => {
                     if (room.peers[room.clientId]) { // check if still connected
                        room.send({ type: 'video_chunk', payload: buffer });
                     }
                });
            }
        };
        
        // Send initial chunk for MediaSource setup on viewer side
        mediaRecorder.addEventListener('dataavailable', (event) => {
            if (event.data && event.data.size > 0) {
                 event.data.arrayBuffer().then(buffer => {
                    room.updateRoomState({ first_chunk: Array.from(new Uint8Array(buffer)) });
                });
            }
        }, { once: true });

        mediaRecorder.start(1000); // chunk every 1 second

    } catch (err) {
        console.error('Error starting stream:', err);
        statusEl.textContent = `Error: ${err.message}`;
        stopBroadcasting();
    }
};

const stopBroadcasting = async () => {
    if (!isBroadcasting) return;

    if (mediaRecorder && mediaRecorder.state === 'recording') {
        mediaRecorder.stop();
    }
    if (localStream) {
        localStream.getTracks().forEach(track => track.stop());
    }
    localStream = null;
    mediaRecorder = null;
    isBroadcasting = false;
    videoPlayer.srcObject = null;
    videoPlayer.src = '';
    videoPlayer.muted = true;
    
    startStreamBtn.classList.remove('hidden');
    stopStreamBtn.classList.add('hidden');
    
    // Only clear broadcaster if I am the one who was broadcasting
    if (broadcasterId === room.clientId) {
        await room.updateRoomState({ broadcaster: null, first_chunk: null });
        broadcasterId = null;
        updateUI();
    }
};


// --- Viewer Functions ---

const startReceiving = () => {
    if (isReceiving) return;
    isReceiving = true;
    
    mediaSource = new MediaSource();
    videoPlayer.src = URL.createObjectURL(mediaSource);
    videoPlayer.muted = false; // Unmute for viewers

    mediaSource.addEventListener('sourceopen', () => {
        try {
            sourceBuffer = mediaSource.addSourceBuffer(MIME_TYPE);
            sourceBuffer.mode = 'sequence';

            // If we already have the first chunk, append it.
            if (room.roomState.first_chunk) {
                const firstChunk = new Uint8Array(room.roomState.first_chunk);
                appendBuffer(firstChunk.buffer);
            }
        } catch (e) {
            console.error('Exception creating source buffer:', e);
        }
    });

    statusEl.textContent = `Status: Watching stream from ${room.roomState.broadcaster.username}`;
    overlay.classList.add('hidden');
    startStreamBtn.disabled = true;
    stopStreamBtn.classList.add('hidden');
};

const stopReceiving = () => {
    if (!isReceiving) return;
    isReceiving = false;

    if (mediaSource && mediaSource.readyState === 'open') {
        try {
            mediaSource.endOfStream();
        } catch (e) {
            console.error('Error ending stream:', e);
        }
    }
    mediaSource = null;
    sourceBuffer = null;
    videoPlayer.src = '';
    videoPlayer.muted = true;
    updateUI();
};

const appendBuffer = (buffer) => {
    if (sourceBuffer && !sourceBuffer.updating) {
        try {
            sourceBuffer.appendBuffer(buffer);
        } catch (e) {
            console.error('Error appending buffer:', e);
        }
    }
};

// --- UI and State Management ---

function updateUI() {
    const currentBroadcaster = room.roomState.broadcaster;
    broadcasterId = currentBroadcaster ? currentBroadcaster.id : null;
    
    if (currentBroadcaster) {
        if (currentBroadcaster.id === room.clientId) {
            // I am the broadcaster
            if (!isBroadcasting) startBroadcasting();
        } else {
            // Someone else is broadcasting
            if (isBroadcasting) stopBroadcasting(); // Stop my stream if I was streaming
            if (!isReceiving) startReceiving();
        }
    } else {
        // No one is broadcasting
        if (isBroadcasting) stopBroadcasting();
        if (isReceiving) stopReceiving();
        statusEl.textContent = 'Status: Ready to stream';
        overlay.classList.remove('hidden');
        overlay.textContent = 'No one is streaming.';
        startStreamBtn.disabled = false;
        startStreamBtn.classList.remove('hidden');
        stopStreamBtn.classList.add('hidden');
    }
}

// --- WebSim Initialization ---

async function initialize() {
    await room.initialize();
    
    usernameEl.textContent = room.peers[room.clientId].username;
    statusEl.textContent = 'Status: Connected';
    
    // Initial UI setup
    updateUI();

    // Listen for room state changes (e.g., broadcaster joining/leaving)
    room.subscribeRoomState((state) => {
        updateUI();
        
        // Special handling for first_chunk for late joiners
        if (isReceiving && state.first_chunk && sourceBuffer && sourceBuffer.buffered.length === 0) {
             const firstChunk = new Uint8Array(state.first_chunk);
             appendBuffer(firstChunk.buffer);
        }
    });

    // Handle incoming video chunks
    room.onmessage = (event) => {
        if (event.data.type === 'video_chunk' && isReceiving) {
            appendBuffer(event.data.payload);
        }
    };
    
    startStreamBtn.onclick = startBroadcasting;
    stopStreamBtn.onclick = stopBroadcasting;

    window.addEventListener('beforeunload', () => {
        if(isBroadcasting) {
            stopBroadcasting();
        }
    });
}

initialize();

