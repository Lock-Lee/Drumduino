// Drumly — Electron main process
const { app, BrowserWindow, ipcMain, shell, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { createRemote } = require('./remote.cjs');
const { createLicenseStore } = require('./license.cjs');

// Renamed from DrumDuino: keep using the old data folder so scores, kits and settings stay.
app.setPath('userData', path.join(app.getPath('appData'), 'DrumDuino'));

let licenseStore = null;
const license = () => (licenseStore ??= createLicenseStore(app.getPath('userData')));
ipcMain.handle('license:status', () => license().status());
ipcMain.handle('license:activate', (_e, key) => license().activate(key));

// Drum score files (MIDI / MusicXML) the app picks up by itself on start.
function scoreDirs() {
  const dirs = [path.join(app.getPath('userData'), 'my-scores')];
  const local = path.join(process.cwd(), 'my-scores');
  if (!app.isPackaged && !dirs.includes(local)) dirs.push(local);
  return dirs;
}
ipcMain.handle('scores:list', () => {
  const out = [];
  for (const dir of scoreDirs()) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!/\.(mid|midi|musicxml|xml)$/i.test(name)) continue;
      try {
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        if (!st.isFile() || st.size > 5 * 1024 * 1024) continue;
        out.push({ name, key: `${name}:${st.size}:${Math.round(st.mtimeMs)}`, data: fs.readFileSync(full).toString('base64') });
      } catch { /* skip unreadable */ }
    }
  }
  return out;
});
ipcMain.handle('scores:openFolder', async () => {
  const dir = scoreDirs()[app.isPackaged ? 0 : scoreDirs().length - 1];
  fs.mkdirSync(dir, { recursive: true });
  return shell.openPath(dir);
});

// Known USB vendor IDs for Arduino boards and common USB-serial chips.
const ARDUINO_VENDORS = new Set([
  '2341', // Arduino SA
  '2a03', // Arduino.org
  '1a86', // CH340 (clone Uno/Nano)
  '0403', // FTDI
  '10c4', // Silicon Labs CP210x
  '1b4f', // SparkFun (Pro Micro)
  '239a'  // Adafruit
]);

let mainWindow = null;
let pendingPortCallback = null;

function hex(n) {
  return (Number(n) || 0).toString(16).padStart(4, '0');
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 980,
    minHeight: 640,
    backgroundColor: '#0F1012',
    title: 'Drumly',
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false // keep audio/input responsive when window is in background
    }
  });

  const ses = mainWindow.webContents.session;

  // Allow Web Serial + Web MIDI for our own page.
  ses.setPermissionCheckHandler((_wc, permission) => {
    return ['serial', 'midi', 'midiSysex'].includes(permission);
  });
  ses.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(['serial', 'midi', 'midiSysex'].includes(permission));
  });
  ses.setDevicePermissionHandler((details) => details.deviceType === 'serial');

  // navigator.serial.requestPort() → let the renderer show our own picker.
  ses.on('select-serial-port', (event, portList, _wc, callback) => {
    event.preventDefault();
    if (pendingPortCallback) pendingPortCallback('');
    pendingPortCallback = callback;
    const ports = portList.map((p) => ({
      portId: p.portId,
      name: p.displayName || p.portName || 'Serial port',
      portName: p.portName || '',
      vendorId: p.vendorId ? hex(parseInt(p.vendorId, 10)) : '',
      likelyArduino: p.vendorId ? ARDUINO_VENDORS.has(hex(parseInt(p.vendorId, 10))) : false
    }));
    mainWindow.webContents.send('serial:ports', ports);
  });

  ipcMain.removeHandler('serial:choose');
  ipcMain.handle('serial:choose', (_e, portId) => {
    if (pendingPortCallback) {
      pendingPortCallback(portId || '');
      pendingPortCallback = null;
    }
    return true;
  });

  // Recording mode: a fixed-size window at a fixed spot that OBS crops out of an application capture.
  //   portrait  560×720 (7:9)  — next to a square camera picture
  //   landscape 960×540 (16:9) — fills a 1920×1080 video exactly (2× on Retina)
  // Keep REC in sync with obs/setup_obs.py.
  const REC = { portrait: { x: 40, y: 110, w: 468, h: 832 }, landscape: { x: 40, y: 110, w: 960, h: 540 } };
  let normalBounds = null;
  ipcMain.removeHandler('window:recMode');
  ipcMain.handle('window:recMode', (_e, mode) => {
    if (!mainWindow) return false;
    const r = REC[mode === 'landscape' ? 'landscape' : 'portrait'];
    if (mode) {
      if (!normalBounds) normalBounds = mainWindow.getBounds();
      if (mainWindow.isFullScreen()) mainWindow.setFullScreen(false);
      mainWindow.setMinimumSize(320, 400);
      // always the same spot on the main display, so OBS can crop it out of an application capture
      const d = screen.getPrimaryDisplay().bounds;
      mainWindow.setContentBounds({ x: d.x + r.x, y: d.y + r.y, width: r.w, height: r.h });
      mainWindow.setTitle('Drumly Rec');
    } else {
      mainWindow.setMinimumSize(980, 640);
      if (normalBounds) mainWindow.setBounds(normalBounds);
      normalBounds = null;
      mainWindow.setTitle('Drumly');
    }
    return true;
  });

  // External links open in the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', 'dist', 'index.html'));
  }
  mainWindow.setMenuBarVisibility(false);
}

// iPhone / iPad as wireless pads (served on the local network while the user has it switched on)
let remote = null;
function getRemote() {
  if (!remote) {
    remote = createRemote({
      tokenFile: path.join(app.getPath('userData'), 'remote-token.txt'),
      onMessage: (msg) => mainWindow?.webContents.send('remote:msg', msg),
      onClients: (n) => mainWindow?.webContents.send('remote:clients', n)
    });
  }
  return remote;
}
ipcMain.handle('remote:start', async () => {
  try {
    return await getRemote().start();
  } catch (e) {
    return { error: e.code === 'EADDRINUSE' ? 'port' : String(e.message || e) };
  }
});
ipcMain.handle('remote:stop', () => {
  remote?.stop();
  return true;
});
ipcMain.on('remote:state', (_e, s) => getRemote().setState(s));
ipcMain.on('remote:flash', (_e, pad, v) => remote?.flash(pad, v));
ipcMain.on('remote:cues', (_e, list) => remote?.send({ t: 'cues', list }));

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
