import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export const TGM_CENTER = { lat: 46.5465, lon: 24.56878 };
const POLL_INTERVAL_MS = 3000;
const BUS_LENGTH = 11.8;
const SOLARIS_LENGTH = 11.2;
const BUS_WIDTH = 2.52;
const WHEEL_RADIUS = 0.48;
const HIGH_LOD_DIST = 320;
const MAX_3D_DIST = 1600;
const BADGE_MAX_DIST = 320;

const ROUTE_ALIASES = {
  '202': '2B',
  '302': '30B',
  '232': '23B',
  '102': '10B',
};

const INACTIVE_ROUTES = new Set(['0', 'NULL', 'NO_', '', '-', 'N/A']);
const INACTIVE_HEADSIGN_WORDS = ['NU TRANSPORT', 'RETRAS', 'GARAJ', 'DEFECT'];

const ROUTE_PALETTE = [
  '#059669', '#0284c7', '#7c3aed', '#d97706', '#dc2626',
  '#0d9488', '#2563eb', '#db2777', '#65a30d', '#ea580c',
];

export function isNearTarguMures(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  const dLatKm = (lat - TGM_CENTER.lat) * 111;
  const dLonKm = (lon - TGM_CENTER.lon) * 76;
  return Math.hypot(dLatKm, dLonKm) <= 25;
}

export function routeColor(route) {
  let hash = 0;
  for (let i = 0; i < route.length; i++) {
    hash = (hash * 31 + route.charCodeAt(i)) | 0;
  }
  return ROUTE_PALETTE[Math.abs(hash) % ROUTE_PALETTE.length];
}

function parseServingBus(raw) {
  if (!raw || !raw.vehicle_id) return null;
  let route = String(raw.route || '').trim();
  if (ROUTE_ALIASES[route]) route = ROUTE_ALIASES[route];
  const upperRoute = route.toUpperCase();
  const headsign = String(raw.headsign || '').trim();
  const upperHead = headsign.toUpperCase();

  if (INACTIVE_ROUTES.has(upperRoute) || !/^[1-9]\d{0,2}[A-Z]?$/i.test(upperRoute)) {
    return null;
  }
  if (INACTIVE_HEADSIGN_WORDS.some((w) => upperHead.includes(w))) {
    return null;
  }

  const lat = Number(raw.lat);
  const lon = Number(raw.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < 46.3 || lat > 46.8 || lon < 24.3 || lon > 24.85) return null;

  const direction = Number.isFinite(Number(raw.direction)) && raw.direction !== null
    ? Number(raw.direction)
    : null;
  const speed = Number.isFinite(Number(raw.speed)) && raw.speed !== null
    ? Number(raw.speed)
    : null;

  return {
    id: String(raw.vehicle_id),
    route: upperRoute,
    lat,
    lon,
    direction,
    speed,
    headsign,
    timestamp: raw.timestamp || raw.generated_utc || null,
    color: routeColor(upperRoute),
  };
}

function bearingDeg(lat1, lon1, lat2, lon2) {
  const cosLat = Math.cos(((lat1 + lat2) * 0.5 * Math.PI) / 180);
  const dEast = (lon2 - lon1) * cosLat;
  const dNorth = lat2 - lat1;
  if (Math.hypot(dEast, dNorth) < 2e-5) return null;
  return ((Math.atan2(dEast, dNorth) * 180) / Math.PI + 360) % 360;
}

function metersBetween(lat1, lon1, lat2, lon2) {
  const cosLat = Math.cos(((lat1 + lat2) * 0.5 * Math.PI) / 180);
  const dNorth = (lat2 - lat1) * 111320;
  const dEast = (lon2 - lon1) * 111320 * cosLat;
  return Math.hypot(dNorth, dEast);
}

export function interpolatedLatLon(bus, now = performance.now()) {
  if (!bus || !bus.durationMs || bus.durationMs <= 0) return [bus.lat, bus.lon];
  const t = Math.min(1, Math.max(0, (now - bus.changedAt) / bus.durationMs));
  return [
    bus.startLat + (bus.lat - bus.startLat) * t,
    bus.startLon + (bus.lon - bus.startLon) * t,
  ];
}

// ---------------------------------------------------------------------------
// Live JSON Feed Scraper/Poller (https://live.transportlocal.ro/journeys.json)
// ---------------------------------------------------------------------------
export class LiveBusFeed {
  constructor() {
    this.buses = new Map(); // id -> bus
    this.listeners = new Set();
    this.timer = null;
    this.started = false;
    this.inFlight = false;
    this.lastUpdatedAt = 0;
    this.lastError = null;
    this._onVis = () => {
      if (!document.hidden && this.started) this.poll();
    };
  }

  onUpdate(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit() {
    const list = [...this.buses.values()];
    for (const fn of this.listeners) {
      try {
        fn(list, this);
      } catch (e) {
        console.warn('Bus feed listener error:', e);
      }
    }
  }

  start() {
    if (this.started) return;
    this.started = true;
    document.addEventListener('visibilitychange', this._onVis);
    this.poll();
  }

  stop() {
    this.started = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    document.removeEventListener('visibilitychange', this._onVis);
  }

  scheduleNext() {
    if (!this.started) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.started && !document.hidden) this.poll();
      else if (this.started) this.scheduleNext();
    }, POLL_INTERVAL_MS);
  }

  async fetchJson() {
    const base = (import.meta.env.BASE_URL || '/').replace(/\/$/, '') + '/';
    const endpoints = [
      `${base}api/tgm-buses`,
      'https://live.transportlocal.ro/journeys.json',
      `https://api.allorigins.win/raw?url=${encodeURIComponent('https://live.transportlocal.ro/journeys.json')}`,
    ];

    let lastErr = null;
    for (const url of endpoints) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 7000);
      try {
        const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const ct = res.headers.get('content-type') || '';
        if (ct.includes('text/html')) throw new Error('HTML fallback instead of JSON');
        const data = await res.json();
        if (data && Array.isArray(data.journeys)) return data.journeys;
        throw new Error('Invalid journeys payload');
      } catch (err) {
        lastErr = err;
      } finally {
        clearTimeout(timeout);
      }
    }
    throw lastErr || new Error('Failed to fetch Târgu Mureș bus feed');
  }

  async poll() {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      const journeys = await this.fetchJson();
      const now = performance.now();
      const next = new Map();
      for (const raw of journeys) {
        const bus = parseServingBus(raw);
        if (!bus) continue;
        const prev = this.buses.get(bus.id);
        if (!prev) {
          bus.startLat = bus.lat;
          bus.startLon = bus.lon;
          bus.changedAt = now;
          bus.lastChangeAt = now;
          bus.durationMs = POLL_INTERVAL_MS;
          bus.speedMps = bus.speed !== null ? bus.speed / 3.6 : 0;
        } else {
          const movedMeters = metersBetween(prev.lat, prev.lon, bus.lat, bus.lon);
          if (bus.direction === null) {
            const movedHeading = bearingDeg(prev.lat, prev.lon, bus.lat, bus.lon);
            bus.direction = movedHeading !== null ? movedHeading : prev.direction;
          }
          if (movedMeters >= 250) {
            bus.startLat = bus.lat;
            bus.startLon = bus.lon;
            bus.changedAt = now;
            bus.lastChangeAt = now;
            bus.durationMs = POLL_INTERVAL_MS;
            bus.speedMps = 0;
          } else if (movedMeters > 0.35) {
            const [curLat, curLon] = interpolatedLatLon(prev, now);
            const dtSec = Math.min(15, Math.max(2.0, (now - prev.lastChangeAt) / 1000));
            bus.startLat = curLat;
            bus.startLon = curLon;
            bus.changedAt = now;
            bus.lastChangeAt = now;
            bus.durationMs = dtSec * 1000;
            bus.speedMps = metersBetween(curLat, curLon, bus.lat, bus.lon) / dtSec;
          } else {
            bus.startLat = prev.startLat;
            bus.startLon = prev.startLon;
            bus.changedAt = prev.changedAt;
            bus.lastChangeAt = prev.lastChangeAt;
            bus.durationMs = prev.durationMs;
            bus.speedMps = prev.speedMps;
          }
        }
        next.set(bus.id, bus);
      }
      this.buses = next;
      this.lastUpdatedAt = Date.now();
      this.lastError = null;
      this.emit();
    } catch (err) {
      this.lastError = err;
    } finally {
      this.inFlight = false;
      this.scheduleNext();
    }
  }
}

// ---------------------------------------------------------------------------
// Real 3D Bus Model Loader (Solaris Urbino 10.5 glTF or optional bus.glb)
// ---------------------------------------------------------------------------
let customBusTemplate = null;
let customBusBounds = { length: SOLARIS_LENGTH, width: BUS_WIDTH, height: 3.0 };
let customBusChecked = false;

function optimizeBusModel(root) {
  root.updateMatrixWorld(true);
  const buckets = new Map();
  const matList = new Map();

  root.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const groups = obj.geometry.groups && obj.geometry.groups.length > 0 && Array.isArray(obj.material)
      ? obj.geometry.groups
      : [{ start: 0, count: Infinity, materialIndex: 0 }];

    for (const grp of groups) {
      const mat = mats[grp.materialIndex] || mats[0];
      if (!mat) continue;
      if (mat.transparent) mat.depthWrite = false;

      let geo = obj.geometry.clone();
      geo.applyMatrix4(obj.matrixWorld);
      if (geo.index && grp.count !== Infinity) {
        const sliced = geo.index.array.slice(grp.start, grp.start + grp.count);
        geo.setIndex(new THREE.BufferAttribute(sliced, 1));
      }
      if (geo.index) geo = geo.toNonIndexed();
      geo.clearGroups();

      const attrNames = Object.keys(geo.attributes).sort().join(',');
      const key = `${mat.uuid}|${attrNames}`;
      matList.set(mat.uuid, mat);
      if (!buckets.has(key)) buckets.set(key, { matUuid: mat.uuid, geos: [] });
      buckets.get(key).geos.push(geo);
    }
  });

  const optimized = new THREE.Group();
  for (const bucket of buckets.values()) {
    const mat = matList.get(bucket.matUuid);
    const merged = bucket.geos.length === 1 ? bucket.geos[0] : mergeGeometries(bucket.geos, false);
    if (merged) {
      optimized.add(new THREE.Mesh(merged, mat));
    }
  }
  return optimized;
}

function finalizeCustomBusScene(model, rotateY, targetLength) {
  const pivot = new THREE.Group();
  model.rotation.y = rotateY;
  pivot.add(model);
  pivot.updateMatrixWorld(true);

  const box = new THREE.Box3().setFromObject(pivot);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);

  const horizMax = Math.max(size.x, size.z) || 1;
  const scale = targetLength / horizMax;
  pivot.scale.setScalar(scale);
  pivot.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);

  const wrap = new THREE.Group();
  wrap.add(pivot);
  customBusBounds = {
    length: size.z * scale,
    width: size.x * scale,
    height: size.y * scale,
  };
  return optimizeBusModel(wrap);
}

async function preloadCustomBusModel(onReady) {
  if (customBusChecked) {
    if (customBusTemplate && onReady) onReady(customBusTemplate);
    return;
  }
  customBusChecked = true;
  const base = (import.meta.env.BASE_URL || '/').replace(/\/$/, '') + '/';

  const draco = new DRACOLoader();
  draco.setDecoderPath(`${base}draco/`);
  const loader = new GLTFLoader();
  loader.setDRACOLoader(draco);

  // 1. Try extracted Sketchfab Solaris Urbino 10.5 (public/models/solaris_bus/scene.gltf)
  try {
    const solarisUrl = `${base}models/solaris_bus/scene.gltf`;
    const res = await fetch(solarisUrl, { method: 'HEAD', cache: 'no-cache' });
    const ct = res.headers.get('content-type') || '';
    if (res.ok && !ct.includes('text/html')) {
      loader.load(
        solarisUrl,
        (gltf) => {
          // Solaris Urbino glTF faces +Z after Sketchfab_model matrix; rotate PI so front faces -Z
          customBusTemplate = finalizeCustomBusScene(gltf.scene, Math.PI, SOLARIS_LENGTH);
          if (onReady) onReady(customBusTemplate);
        },
        undefined,
        () => {}
      );
      return;
    }
  } catch {
    // Fall through to bus.glb check
  }

  // 2. Optional fallback override: public/models/bus.glb
  try {
    const url = `${base}models/bus.glb`;
    const res = await fetch(url, { cache: 'no-cache' });
    if (!res.ok) return;
    const buf = await res.arrayBuffer();
    if (buf.byteLength < 12) return;
    const magic = new DataView(buf).getUint32(0, true);
    if (magic !== 0x46546c67) return;

    loader.parse(
      buf,
      `${base}models/`,
      (gltf) => {
        const box = new THREE.Box3().setFromObject(gltf.scene);
        const size = new THREE.Vector3();
        box.getSize(size);
        const rotY = size.x > size.z ? Math.PI / 2 : 0;
        customBusTemplate = finalizeCustomBusScene(gltf.scene, rotY, BUS_LENGTH);
        if (onReady) onReady(customBusTemplate);
      },
      () => {}
    );
  } catch {
    // Procedural Electric City Bus will be used
  }
}

let sharedBusAssets = null;
const routeSignCache = new Map();
const badgeCache = new Map();

function getSharedBusAssets() {
  if (sharedBusAssets) return sharedBusAssets;

  const mats = {
    body: new THREE.MeshStandardMaterial({ color: 0x059669, metalness: 0.35, roughness: 0.35 }),
    upper: new THREE.MeshStandardMaterial({ color: 0xf1f5f9, metalness: 0.2, roughness: 0.4 }),
    darkTrim: new THREE.MeshStandardMaterial({ color: 0x111827, metalness: 0.35, roughness: 0.55 }),
    roofPod: new THREE.MeshStandardMaterial({ color: 0xe2e8f0, metalness: 0.25, roughness: 0.45 }),
    chrome: new THREE.MeshStandardMaterial({ color: 0xcbd5e1, metalness: 0.85, roughness: 0.2 }),
    glass: new THREE.MeshPhysicalMaterial({
      color: 0x7dd3fc,
      metalness: 0.1,
      roughness: 0.08,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    }),
    floor: new THREE.MeshStandardMaterial({ color: 0x334155, roughness: 0.85 }),
    seat: new THREE.MeshStandardMaterial({ color: 0x1d4ed8, roughness: 0.6 }),
    pole: new THREE.MeshStandardMaterial({ color: 0xfacc15, metalness: 0.4, roughness: 0.35 }),
    headlight: new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xfffbeb, emissiveIntensity: 0.95 }),
    taillight: new THREE.MeshStandardMaterial({ color: 0xef4444, emissive: 0xdc2626, emissiveIntensity: 0.8 }),
    amber: new THREE.MeshStandardMaterial({ color: 0xf59e0b, emissive: 0xd97706, emissiveIntensity: 0.6 }),
    interiorLed: new THREE.MeshBasicMaterial({ color: 0xfef9c3 }),
    tire: new THREE.MeshStandardMaterial({ color: 0x171717, roughness: 0.9 }),
    rim: new THREE.MeshStandardMaterial({ color: 0xd4d4d8, metalness: 0.85, roughness: 0.2 }),
    driverSkin: new THREE.MeshStandardMaterial({ color: 0xf1c27d, roughness: 0.7 }),
    driverVest: new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.6 }),
  };

  const geos = {
    lowerHull: new THREE.BoxGeometry(BUS_WIDTH, 0.78, BUS_LENGTH),
    frontSkirt: new THREE.BoxGeometry(BUS_WIDTH - 0.06, 0.38, 0.3),
    upperRoof: new THREE.BoxGeometry(BUS_WIDTH - 0.08, 0.34, BUS_LENGTH - 0.15),
    pillar: new THREE.BoxGeometry(0.11, 1.38, 0.14),
    cornerPillar: new THREE.BoxGeometry(0.15, 1.42, 0.18),
    rearPanel: new THREE.BoxGeometry(BUS_WIDTH - 0.1, 1.38, 0.14),
    sideGlass: new THREE.BoxGeometry(0.04, 1.24, 10.6),
    windshield: new THREE.BoxGeometry(BUS_WIDTH - 0.22, 1.5, 0.06),
    doorFrame: new THREE.BoxGeometry(0.07, 1.98, 1.24),
    doorGlass: new THREE.BoxGeometry(0.08, 1.35, 1.04),
    doorStripe: new THREE.BoxGeometry(0.09, 0.08, 1.16),
    floor: new THREE.BoxGeometry(BUS_WIDTH - 0.18, 0.08, BUS_LENGTH - 0.4),
    seatBase: new THREE.BoxGeometry(0.44, 0.12, 0.42),
    seatBack: new THREE.BoxGeometry(0.44, 0.56, 0.09),
    pole: new THREE.CylinderGeometry(0.025, 0.025, 1.85, 6),
    grabRail: new THREE.CylinderGeometry(0.02, 0.02, 9.2, 6),
    ledStrip: new THREE.BoxGeometry(0.28, 0.04, 9.5),
    batteryPod: new THREE.BoxGeometry(1.78, 0.32, 3.6),
    acPod: new THREE.BoxGeometry(1.7, 0.28, 2.2),
    chargeRail: new THREE.BoxGeometry(0.06, 0.08, 1.6),
    mirrorArm: new THREE.BoxGeometry(0.28, 0.05, 0.05),
    mirrorHead: new THREE.BoxGeometry(0.1, 0.32, 0.16),
    headlight: new THREE.BoxGeometry(0.38, 0.16, 0.08),
    taillight: new THREE.BoxGeometry(0.16, 0.38, 0.08),
    dash: new THREE.BoxGeometry(1.05, 0.55, 0.55),
    steeringWheel: new THREE.TorusGeometry(0.2, 0.03, 6, 14),
    tire: new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, 0.32, 16),
    rim: new THREE.CylinderGeometry(0.26, 0.26, 0.33, 10),
    hub: new THREE.CylinderGeometry(0.1, 0.1, 0.35, 8),
    signFront: new THREE.PlaneGeometry(1.55, 0.34),
    signSide: new THREE.PlaneGeometry(1.25, 0.26),
    signRear: new THREE.PlaneGeometry(0.75, 0.28),
  };

  geos.tire.rotateZ(Math.PI / 2);
  geos.rim.rotateZ(Math.PI / 2);
  geos.hub.rotateZ(Math.PI / 2);
  geos.grabRail.rotateX(Math.PI / 2);

  sharedBusAssets = { mats, geos };
  return sharedBusAssets;
}

function getRouteLedMaterial(route) {
  let tex = routeSignCache.get(route);
  if (!tex) {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 64;
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#090d16';
    ctx.fillRect(0, 0, c.width, c.height);
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, c.width - 4, c.height - 4);
    ctx.fillStyle = '#fbbf24';
    ctx.font = 'bold 42px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`LINIA ${route}`, c.width / 2, c.height / 2 + 2);
    tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    routeSignCache.set(route, tex);
  }
  return new THREE.MeshBasicMaterial({ map: tex });
}

function getBusBadgeMaterial(route, id, color) {
  const key = `${route}|${id}|${color}`;
  let tex = badgeCache.get(key);
  if (!tex) {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 76;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, c.width, c.height);

    // Pill background
    ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    ctx.strokeStyle = color || '#10b981';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.roundRect(6, 6, c.width - 12, c.height - 12, 18);
    ctx.fill();
    ctx.stroke();

    // Route pill
    ctx.fillStyle = color || '#10b981';
    ctx.beginPath();
    ctx.roundRect(14, 14, 86, c.height - 28, 12);
    ctx.fill();

    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 28px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(route, 57, c.height / 2 + 1);

    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 22px "Segoe UI", Arial, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(id, 112, c.height / 2 + 1);

    tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    badgeCache.set(key, tex);
  }
  return new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: true });
}

function makeBusWheel(assets) {
  const g = new THREE.Group();
  g.add(
    new THREE.Mesh(assets.geos.tire, assets.mats.tire),
    new THREE.Mesh(assets.geos.rim, assets.mats.rim),
    new THREE.Mesh(assets.geos.hub, assets.mats.darkTrim)
  );
  return g;
}

export function buildElectricBusMesh(route, id, color) {
  const assets = getSharedBusAssets();
  const { mats, geos } = assets;
  const root = new THREE.Group();
  const lowLod = new THREE.Group();
  root.add(lowLod);

  let highLod = null;
  if (customBusTemplate) {
    highLod = customBusTemplate.clone(true);
    root.add(highLod);
  }

  const body = new THREE.Group();
  lowLod.add(body);
  const wheels = [];

  // Accent livery stripe colored by route or Târgu Mureș emerald
  const accentMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(color || 0x059669),
    metalness: 0.3,
    roughness: 0.35,
  });

  // Lower chassis & bumper skirt
  const lower = new THREE.Mesh(geos.lowerHull, mats.body);
  lower.position.set(0, 0.86, 0);
  body.add(lower);

  const fBumper = new THREE.Mesh(geos.frontSkirt, mats.darkTrim);
  fBumper.position.set(0, 0.42, -BUS_LENGTH / 2 + 0.12);
  const rBumper = new THREE.Mesh(geos.frontSkirt, mats.darkTrim);
  rBumper.position.set(0, 0.42, BUS_LENGTH / 2 - 0.12);
  body.add(fBumper, rBumper);

  // Side route accent belt
  const beltGeo = new THREE.BoxGeometry(BUS_WIDTH + 0.02, 0.18, BUS_LENGTH - 0.25);
  const belt = new THREE.Mesh(beltGeo, accentMat);
  belt.position.set(0, 1.18, 0);
  body.add(belt);

  // Upper roof cap
  const roof = new THREE.Mesh(geos.upperRoof, mats.upper);
  roof.position.set(0, 2.74, 0);
  body.add(roof);

  // Corner & window pillars
  const pillarZs = [-5.75, -4.4, -2.6, -0.8, 0.9, 2.6, 4.3, 5.75];
  for (const pz of pillarZs) {
    const isCorner = Math.abs(pz) > 5.5;
    const g = isCorner ? geos.cornerPillar : geos.pillar;
    const pL = new THREE.Mesh(g, mats.darkTrim);
    pL.position.set(-BUS_WIDTH / 2 + 0.08, 1.94, pz);
    const pR = new THREE.Mesh(g, mats.darkTrim);
    pR.position.set(BUS_WIDTH / 2 - 0.08, 1.94, pz);
    body.add(pL, pR);
  }

  // Rear solid bulkhead
  const rearWall = new THREE.Mesh(geos.rearPanel, mats.upper);
  rearWall.position.set(0, 1.92, BUS_LENGTH / 2 - 0.1);
  body.add(rearWall);

  // Interior floor
  const floor = new THREE.Mesh(geos.floor, mats.floor);
  floor.position.set(0, 0.52, 0);
  body.add(floor);

  // Interior ceiling LED strip
  const ledStrip = new THREE.Mesh(geos.ledStrip, mats.interiorLed);
  ledStrip.position.set(0, 2.55, 0.1);
  body.add(ledStrip);

  // Driver cabin + seated driver
  const dash = new THREE.Mesh(geos.dash, mats.darkTrim);
  dash.position.set(-0.58, 0.85, -5.05);
  const sWheel = new THREE.Mesh(geos.steeringWheel, mats.darkTrim);
  sWheel.position.set(-0.62, 1.24, -4.85);
  sWheel.rotation.x = Math.PI / 3;
  const dTorso = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.5, 0.26), mats.driverVest);
  dTorso.position.set(-0.62, 1.15, -4.45);
  const dHead = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.25, 0.24), mats.driverSkin);
  dHead.position.set(-0.62, 1.55, -4.45);
  body.add(dash, sWheel, dTorso, dHead);

  // Full Interior passenger seats (left & right rows + rear bench)
  const seatZs = [-3.1, -2.2, -1.3, -0.4, 1.5, 2.4, 3.3, 4.2, 5.0];
  for (const sz of seatZs) {
    for (const sx of [-0.82, 0.82]) {
      if (sx > 0 && (Math.abs(sz + 3.5) < 0.8 || Math.abs(sz - 0.3) < 0.8 || Math.abs(sz - 4.0) < 0.8)) {
        continue;
      }
      const base = new THREE.Mesh(geos.seatBase, mats.seat);
      base.position.set(sx, 0.84, sz);
      const back = new THREE.Mesh(geos.seatBack, mats.seat);
      back.position.set(sx, 1.16, sz + 0.17);
      body.add(base, back);
    }
  }

  // Yellow vertical handrails & overhead grab bars
  for (const pz of [-3.4, -1.6, 0.6, 2.8, 4.4]) {
    const poleL = new THREE.Mesh(geos.pole, mats.pole);
    poleL.position.set(-0.42, 1.48, pz);
    const poleR = new THREE.Mesh(geos.pole, mats.pole);
    poleR.position.set(0.42, 1.48, pz);
    body.add(poleL, poleR);
  }
  const railL = new THREE.Mesh(geos.grabRail, mats.pole);
  railL.position.set(-0.42, 2.34, 0.3);
  const railR = new THREE.Mesh(geos.grabRail, mats.pole);
  railR.position.set(0.42, 2.34, 0.3);
  body.add(railL, railR);

  // 3 double passenger doors on right side (+X)
  for (const dz of [-4.1, 0.1, 3.9]) {
    const frame = new THREE.Mesh(geos.doorFrame, mats.darkTrim);
    frame.position.set(BUS_WIDTH / 2 - 0.03, 1.48, dz);
    const dGlass = new THREE.Mesh(geos.doorGlass, mats.glass);
    dGlass.position.set(BUS_WIDTH / 2 - 0.02, 1.58, dz);
    const dStripe = new THREE.Mesh(geos.doorStripe, mats.pole);
    dStripe.position.set(BUS_WIDTH / 2 - 0.01, 0.82, dz);
    body.add(frame, dGlass, dStripe);
  }

  // Panoramic glazing
  const glassL = new THREE.Mesh(geos.sideGlass, mats.glass);
  glassL.position.set(-BUS_WIDTH / 2 + 0.05, 1.94, 0);
  const glassR = new THREE.Mesh(geos.sideGlass, mats.glass);
  glassR.position.set(BUS_WIDTH / 2 - 0.05, 1.94, 0);
  const windshield = new THREE.Mesh(geos.windshield, mats.glass);
  windshield.position.set(0, 1.78, -BUS_LENGTH / 2 + 0.06);
  windshield.rotation.x = 0.08;
  body.add(glassL, glassR, windshield);

  // Roof battery pack, HVAC unit & pantograph rails
  const batteryPod = new THREE.Mesh(geos.batteryPod, mats.roofPod);
  batteryPod.position.set(0, 3.04, -1.8);
  const acPod = new THREE.Mesh(geos.acPod, mats.roofPod);
  acPod.position.set(0, 3.02, 2.1);
  const rail1 = new THREE.Mesh(geos.chargeRail, mats.chrome);
  rail1.position.set(-0.35, 3.22, -2.3);
  const rail2 = new THREE.Mesh(geos.chargeRail, mats.chrome);
  rail2.position.set(0.35, 3.22, -2.3);
  body.add(batteryPod, acPod, rail1, rail2);

  // Side mirrors
  for (const side of [-1, 1]) {
    const arm = new THREE.Mesh(geos.mirrorArm, mats.darkTrim);
    arm.position.set(side * (BUS_WIDTH / 2 + 0.12), 2.12, -BUS_LENGTH / 2 + 0.12);
    const head = new THREE.Mesh(geos.mirrorHead, mats.darkTrim);
    head.position.set(side * (BUS_WIDTH / 2 + 0.25), 2.02, -BUS_LENGTH / 2 + 0.06);
    body.add(arm, head);
  }

  // Headlights & Taillights
  for (const side of [-1, 1]) {
    const hl = new THREE.Mesh(geos.headlight, mats.headlight);
    hl.position.set(side * 0.92, 0.72, -BUS_LENGTH / 2 - 0.01);
    const tl = new THREE.Mesh(geos.taillight, mats.taillight);
    tl.position.set(side * 1.02, 1.02, BUS_LENGTH / 2 + 0.01);
    const ind = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.1, 0.08), mats.amber);
    ind.position.set(side * 1.08, 2.74, -BUS_LENGTH / 2 - 0.01);
    body.add(hl, tl, ind);
  }

  // 4 Wheel assemblies (for low-LOD / procedural mode)
  const wheelCoords = [
    [-BUS_WIDTH / 2 + 0.14, WHEEL_RADIUS, -3.2],
    [BUS_WIDTH / 2 - 0.14, WHEEL_RADIUS, -3.2],
    [-BUS_WIDTH / 2 + 0.14, WHEEL_RADIUS, 3.1],
    [BUS_WIDTH / 2 - 0.14, WHEEL_RADIUS, 3.1],
  ];
  for (const [wx, wy, wz] of wheelCoords) {
    const w = makeBusWheel(assets);
    w.position.set(wx, wy, wz);
    lowLod.add(w);
    wheels.push(w);
  }

  // Dynamic LED route signs (on low-LOD procedural body)
  const ledMat = getRouteLedMaterial(route);
  const fSign = new THREE.Mesh(geos.signFront, ledMat);
  fSign.position.set(0, 2.68, -BUS_LENGTH / 2 - 0.02);
  fSign.rotation.y = Math.PI;
  const sSign = new THREE.Mesh(geos.signSide, ledMat);
  sSign.position.set(BUS_WIDTH / 2 + 0.02, 2.38, -2.0);
  sSign.rotation.y = Math.PI / 2;
  const rSign = new THREE.Mesh(geos.signRear, ledMat);
  rSign.position.set(0, 2.52, BUS_LENGTH / 2 + 0.02);
  body.add(fSign, sSign, rSign);

  // Floating route + vehicle ID sprite above roof
  const badgeHeight = (highLod ? customBusBounds.height : 3.2) + 1.05;
  const badge = new THREE.Sprite(getBusBadgeMaterial(route, id, color));
  badge.position.set(0, badgeHeight, 0);
  badge.scale.set(4.8, 1.42, 1);
  root.add(badge);

  if (highLod) lowLod.visible = false;

  return { mesh: root, highLod, lowLod, body, wheels, badge };
}

// ---------------------------------------------------------------------------
// 3D Live Bus Manager on Târgu Mureș Streets
// ---------------------------------------------------------------------------
export class BusManager {
  constructor(scene, world, proj, feed, loc) {
    this.scene = scene;
    this.world = world;
    this.proj = proj;
    this.feed = feed;
    this.loc = loc;
    this.active = isNearTarguMures(loc.lat, loc.lon);

    this.group = new THREE.Group();
    this.scene.add(this.group);

    this.buses = new Map(); // id -> LiveBusState
    this._groundSeq = 0;

    preloadCustomBusModel(() => {
      // Upgrade existing procedural buses if user dropped a custom public/models/bus.glb
      for (const entry of this.buses.values()) {
        this.rebuildEntryMesh(entry);
      }
    });

    this._unsub = this.feed.onUpdate((list) => this.onFeedUpdate(list));
  }

  rebuildEntryMesh(entry) {
    if (entry.visual) {
      this.group.remove(entry.visual.mesh);
    }
    entry.visual = buildElectricBusMesh(entry.route, entry.id, entry.color);
    entry.visual.mesh.position.set(entry.x, entry.y, entry.z);
    entry.visual.mesh.rotation.y = entry.yaw;
    this.group.add(entry.visual.mesh);
  }

  directionToYaw(deg) {
    return -(((deg - (this.proj.turn || 0)) * Math.PI) / 180);
  }

  async onFeedUpdate(list) {
    if (!this.active) return;

    const seen = new Set();
    const pts = [];
    const targets = [];

    for (const bus of list) {
      seen.add(bus.id);
      const [bx, bz] = this.proj.lonLatToBlock(bus.lon, bus.lat);
      pts.push(bx, bz);
      targets.push({ bus, bx, bz });
    }

    // Remove buses no longer active
    for (const [id, entry] of this.buses) {
      if (!seen.has(id)) {
        this.group.remove(entry.visual.mesh);
        this.buses.delete(id);
      }
    }

    if (targets.length === 0) return;

    // Batch query exact street/terrain Y from worker
    const seq = ++this._groundSeq;
    let ys = null;
    try {
      ys = await this.world.groundY(pts);
    } catch {
      return;
    }
    if (seq !== this._groundSeq) return; // superseded by newer poll

    const now = performance.now();
    for (let i = 0; i < targets.length; i++) {
      const { bus, bx, bz } = targets[i];
      const gy = Number.isFinite(ys[i]) && ys[i] > 10 ? ys[i] : 365;
      let entry = this.buses.get(bus.id);

      if (!entry) {
        const initYaw = bus.direction !== null ? this.directionToYaw(bus.direction) : 0;
        const visual = buildElectricBusMesh(bus.route, bus.id, bus.color);
        visual.mesh.position.set(bx, gy, bz);
        visual.mesh.rotation.y = initYaw;
        this.group.add(visual.mesh);
        entry = {
          id: bus.id,
          route: bus.route,
          color: bus.color,
          lat: bus.lat,
          lon: bus.lon,
          x: bx,
          y: gy,
          z: bz,
          tx: bx,
          ty: gy,
          tz: bz,
          speed: 0,
          lastChangeAt: now,
          yaw: initYaw,
          targetYaw: initYaw,
          wheelSpin: 0,
          visual,
        };
        this.buses.set(bus.id, entry);
      } else {
        if (entry.route !== bus.route) {
          entry.route = bus.route;
          entry.color = bus.color;
          this.rebuildEntryMesh(entry);
        }

        const targetDx = bx - entry.tx;
        const targetDz = bz - entry.tz;
        const targetMoved = Math.hypot(targetDx, targetDz);

        if (targetMoved > 0.35) {
          const curDx = bx - entry.x;
          const curDz = bz - entry.z;
          const distFromCur = Math.hypot(curDx, curDz);

          if (distFromCur >= 250) {
            entry.x = bx;
            entry.y = gy;
            entry.z = bz;
            entry.speed = 0;
          } else {
            const dtSec = Math.min(15, Math.max(2.0, (now - entry.lastChangeAt) / 1000));
            entry.speed = Math.min(30, Math.max(0.4, distFromCur / dtSec));
          }

          if (distFromCur > 0.6 && distFromCur < 250) {
            entry.targetYaw = Math.atan2(-curDx, -curDz);
          } else if (bus.direction !== null) {
            entry.targetYaw = this.directionToYaw(bus.direction);
          }

          entry.lastChangeAt = now;
          entry.lat = bus.lat;
          entry.lon = bus.lon;
          entry.tx = bx;
          entry.ty = gy;
          entry.tz = bz;
        } else if (bus.direction !== null) {
          entry.targetYaw = this.directionToYaw(bus.direction);
        }
      }
    }
  }

  update(dt, camera) {
    if (!this.active) {
      this.group.visible = false;
      return;
    }
    this.group.visible = true;

    const maxYawStep = 2.8 * dt;
    const cx = camera ? camera.position.x : 0;
    const cz = camera ? camera.position.z : 0;

    for (const entry of this.buses.values()) {
      const prevX = entry.x;
      const prevZ = entry.z;

      // Move linearly at constant speed X (m/s) from previous point to current target
      const dx = entry.tx - entry.x;
      const dz = entry.tz - entry.z;
      const rem = Math.hypot(dx, dz);
      if (rem > 0.01 && entry.speed > 0) {
        const step = Math.min(rem, entry.speed * dt);
        const frac = step / rem;
        entry.x += dx * frac;
        entry.z += dz * frac;
        entry.y += (entry.ty - entry.y) * frac;
      } else {
        entry.y += (entry.ty - entry.y) * Math.min(1, dt * 6);
      }

      const yawDiff = Math.atan2(
        Math.sin(entry.targetYaw - entry.yaw),
        Math.cos(entry.targetYaw - entry.yaw)
      );
      if (Math.abs(yawDiff) <= maxYawStep) {
        entry.yaw = entry.targetYaw;
      } else {
        entry.yaw += Math.sign(yawDiff) * maxYawStep;
      }

      // Refine surface height using laser/street groundDelta when local chunk is loaded
      const surfaceDelta = this.world.groundDelta ? this.world.groundDelta(entry.x, entry.ty, entry.z) : 0;
      const renderY = entry.y + surfaceDelta;

      const mesh = entry.visual.mesh;
      const dist = Math.hypot(entry.x - cx, entry.z - cz);
      const visible = dist <= MAX_3D_DIST;
      mesh.visible = visible;
      if (!visible) continue;

      mesh.position.set(entry.x, renderY, entry.z);
      mesh.rotation.y = entry.yaw;

      const useHighLod = Boolean(entry.visual.highLod && dist <= HIGH_LOD_DIST);
      if (entry.visual.highLod) {
        entry.visual.highLod.visible = useHighLod;
        entry.visual.lowLod.visible = !useHighLod;
      }

      // Spin wheels when using low-LOD procedural model
      const stepDist = Math.hypot(entry.x - prevX, entry.z - prevZ);
      if (!useHighLod && stepDist > 1e-4) {
        entry.wheelSpin -= stepDist / WHEEL_RADIUS;
        for (const w of entry.visual.wheels) {
          w.rotation.x = entry.wheelSpin;
        }
      }

      // Scale & fade floating route badge cleanly by distance
      const badge = entry.visual.badge;
      if (badge) {
        const showBadge = dist <= BADGE_MAX_DIST;
        badge.visible = showBadge;
        if (showBadge) {
          const s = THREE.MathUtils.clamp(dist / 35, 0.9, 3.2);
          badge.scale.set(4.6 * s, 1.36 * s, 1);
        }
      }
    }
  }

  getMinimapBuses() {
    if (!this.active) return [];
    const list = [];
    for (const entry of this.buses.values()) {
      list.push({
        id: entry.id,
        route: entry.route,
        color: entry.color,
        x: entry.x,
        z: entry.z,
        yaw: entry.yaw,
      });
    }
    return list;
  }

  dispose() {
    if (this._unsub) this._unsub();
    for (const entry of this.buses.values()) {
      this.group.remove(entry.visual.mesh);
    }
    this.buses.clear();
  }
}
