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
                console.log("Screen share prompt was cancelled or failed.", e);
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
                console.error("Could not get user media", e);
                 if (streamsToCombine.length === 0) {
                     statusEl.textContent = `Error: ${e.message}`;
                     return;
                 }
            }
        }
        
        if (streamsToCombine.length === 0) {
            console.log("No streams were acquired.");
            return;
        }

        localStream = new MediaStream();
        streamsToCombine.forEach(stream => {
            stream.getTracks().forEach(track => {
                localStream.addTrack(track);
            });
        });
        
        // Stop stream if user stops sharing via browser UI
        localStream.getVideoTracks()[0].addEventListener('ended', stopBroadcasting);


        videoPlayer.srcObject = localStream;
        videoPlayer.muted = true; // Mute local preview
        isBroadcasting = true;

        streamOptions.classList.add('hidden');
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

        const sendChunk = (event) => {
            if (event.data && event.data.size > 0) {
                event.data.arrayBuffer().then(buffer => {
                    if (room.peers[room.clientId] && isBroadcasting) { // check if still connected
                        room.send({ type: 'video_chunk', payload: buffer });
                    }
                });
            }
        };
        
        const sendFirstChunk = (event) => {
            if (event.data && event.data.size > 0) {
                 event.data.arrayBuffer().then(buffer => {
                    // This first chunk contains initialization data for the MediaSource
                    room.updateRoomState({ first_chunk: Array.from(new Uint8Array(buffer)) });
                });
                // Send this first chunk via the regular channel too, for good measure
                sendChunk(event);
                // Remove this specific listener after it has run once
                mediaRecorder.removeEventListener('dataavailable', sendFirstChunk);
            }
        };

        mediaRecorder.addEventListener('dataavailable', sendFirstChunk);
        mediaRecorder.addEventListener('dataavailable', sendChunk);
        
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
    streamOptions.classList.remove('hidden');
    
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
            if (room.roomState.first_chunk && sourceBuffer.buffered.length === 0) {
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
    streamOptions.classList.add('hidden');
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
        streamOptions.classList.remove('hidden');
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
            // Ensure source buffer is ready and not already processing this chunk
            if (sourceBuffer && sourceBuffer.buffered.length > 0) {
                 appendBuffer(event.data.payload);
            }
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