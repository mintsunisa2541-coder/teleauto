const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');
const { createClient } = require('@supabase/supabase-js');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');

dotenv.config();

const app = express();
app.set('trust proxy', 1);
app.use(cors());
app.use(express.json());

const AUTO_TRIAL_ENABLED = (process.env.AUTO_TRIAL_ENABLED || 'true').toLowerCase() !== 'false';

const PORT = process.env.PORT || 3000;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const TELEGRAM_API_ID = parseInt(process.env.TELEGRAM_API_ID, 10);
const TELEGRAM_API_HASH = process.env.TELEGRAM_API_HASH;

const ADMIN_TG_BOT_TOKEN = process.env.ADMIN_TG_BOT_TOKEN || '';
const ADMIN_TG_CHAT_ID = process.env.ADMIN_TG_CHAT_ID || '';
const MINIAPP_BOT_TOKEN = process.env.MINIAPP_BOT_TOKEN || ADMIN_TG_BOT_TOKEN;

const DEFAULT_ADMINS = ['mintsunisa@teleauto.app', 'huimin168@teleauto.app', 'admin@teleauto.app'];
const ENV_ADMINS = (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
const ADMIN_EMAILS = [...new Set([...DEFAULT_ADMINS, ...ENV_ADMINS])];

const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

async function authenticateUser(req, res, next) {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({ success: false, error: 'ไม่พบ Token กรุณาล็อกอินใหม่อีกครั้ง' });
        }

        const token = authHeader.split(' ')[1];
        if (!token || token === 'null' || token === 'undefined') {
            return res.status(401).json({ success: false, error: 'Token ว่างเปล่า กรุณาออกจากระบบแล้วเข้าสู่ระบบใหม่' });
        }

        const { data: { user }, error } = await supabase.auth.getUser(token);

        if (error || !user) {
            return res.status(401).json({
                success: false,
                error: `ตรวจสอบสิทธิ์ไม่ผ่าน: ${error ? error.message : 'ไม่พบข้อมูลผู้ใช้'}`
            });
        }

        req.user = user;
        req.isAdmin = ADMIN_EMAILS.includes((user.email || '').toLowerCase());
        next();
    } catch (err) {
        return res.status(401).json({ success: false, error: err.message });
    }
}

function requireAdmin(req, res, next) {
    if (!req.isAdmin) {
        return res.status(403).json({ success: false, error: 'ปฏิเสธการเข้าถึง: เฉพาะผู้ดูแลระบบเท่านั้น' });
    }
    next();
}

async function checkUserLicenseValid(userId) {
    const { data, error } = await supabase
        .from('licenses')
        .select('*')
        .eq('user_id', userId)
        .maybeSingle();

    if (error || !data || !data.is_active || data.plan_type === 'PENDING_APPROVAL') {
        return { valid: false, license: null };
    }
    const expireDate = new Date(data.expire_at);
    if (isNaN(expireDate.getTime()) || new Date() > expireDate) {
        return { valid: false, license: data };
    }
    return { valid: true, license: data };
}

async function requireActiveLicense(req, res, next) {
    const userId = req.user.id;
    try {
        const { data, error } = await supabase
            .from('licenses')
            .select('*')
            .eq('user_id', userId)
            .maybeSingle();

        if (error) throw error;

        if (!data || !data.is_active || data.plan_type === 'PENDING_APPROVAL') {
            return res.status(403).json({
                success: false,
                message: 'บัญชีของคุณยังไม่ได้รับการอนุมัติสิทธิ์ใช้งาน กรุณารอแอดมินอนุมัติสิทธิ์ก่อน'
            });
        }

        const expireDate = new Date(data.expire_at);
        if (isNaN(expireDate.getTime()) || new Date() > expireDate) {
            return res.status(403).json({
                success: false,
                message: 'สิทธิ์การใช้งานของคุณหมดอายุแล้ว กรุณาติดต่อผู้ดูแล @huimin168 เพื่อต่ออายุ'
            });
        }

        req.license = data;
        next();
    } catch (err) {
        return res.status(500).json({ success: false, message: `ตรวจสอบสิทธิ์ VIP ล้มเหลว: ${err.message}` });
    }
}

const userQueues = new Map();
const userLoopConfigs = new Map();
const userRotationConfigs = new Map();
const userStealthConfigs = new Map();
const userFailedGroups = new Map();
const loginClients = new Map();
const adminNotifications = [];
const hydratedUserConfigs = new Set();
let isServerShuttingDown = false;
let persistentQueueTableReady = true;
let missingTableWarned = false;

async function persistQueueState(userId, patch = {}) {
    if (isServerShuttingDown || !persistentQueueTableReady || !userId) return;
    try {
        const q = userQueues.get(userId);
        const loopHours = typeof patch.loop_hours === 'number'
            ? patch.loop_hours
            : (q ? (q.loopHours ?? 0) : (userLoopConfigs.get(userId) || 0));
        const rotateCount = typeof patch.rotate_count === 'number'
            ? patch.rotate_count
            : (q ? (q.rotateCount ?? 1) : (userRotationConfigs.get(userId) || 1));
        const stealthConfig = patch.stealth_config
            ? sanitizeStealthConfig(patch.stealth_config, getUserStealthConfig(userId))
            : (q && q.stealth ? q.stealth : getUserStealthConfig(userId));

        const payload = {
            user_id: userId,
            is_running: typeof patch.is_running === 'boolean' ? patch.is_running : Boolean(q && q.isRunning),
            loop_hours: Math.max(0, parseInt(loopHours, 10) || 0),
            rotate_count: [1, 3, 5].includes(parseInt(rotateCount, 10)) ? parseInt(rotateCount, 10) : 1,
            stealth_config: stealthConfig,
            cycle_count: typeof patch.cycle_count === 'number' ? patch.cycle_count : (q ? (q.cycleCount || 1) : 1),
            is_waiting_next_loop: typeof patch.is_waiting_next_loop === 'boolean'
                ? patch.is_waiting_next_loop
                : Boolean(q && q.isWaitingNextLoop),
            next_run_at: typeof patch.next_run_at !== 'undefined'
                ? patch.next_run_at
                : (q && q.nextRunAt ? q.nextRunAt : null),
            updated_at: new Date().toISOString()
        };
        if (typeof patch.username === 'string' && patch.username) {
            payload.username = patch.username;
        } else if (q && q.username) {
            payload.username = q.username;
        }

        const { error } = await supabase
            .from('user_queue_states')
            .upsert(payload, { onConflict: 'user_id' });

        if (error) {
            const msg = String(error.message || '');
            if (msg.includes('user_queue_states') && (msg.includes('does not exist') || msg.includes('schema cache'))) {
                persistentQueueTableReady = false;
                if (!missingTableWarned) {
                    missingTableWarned = true;
                    console.warn('⚠️ ยังไม่พบตาราง user_queue_states ใน Supabase — กรุณารันคำสั่ง SQL เพื่อเปิดใช้งานระบบ Auto-Resume กันคิวหลุด');
                }
            } else {
                console.error('persistQueueState error:', error.message);
            }
        }
    } catch (err) {
        console.error('persistQueueState exception:', err.message);
    }
}

async function markQueueStoppedInDB(userId, extraPatch = {}) {
    if (isServerShuttingDown || !userId) return;
    await persistQueueState(userId, {
        is_running: false,
        is_waiting_next_loop: false,
        next_run_at: null,
        ...extraPatch
    });
}

async function deleteQueueStateFromDB(userId) {
    if (!persistentQueueTableReady || !userId) return;
    try {
        await supabase.from('user_queue_states').delete().eq('user_id', userId);
    } catch (e) {}
}

async function hydrateUserConfigFromDB(userId) {
    if (!persistentQueueTableReady || !userId || hydratedUserConfigs.has(userId)) return;
    hydratedUserConfigs.add(userId);
    try {
        const { data, error } = await supabase
            .from('user_queue_states')
            .select('loop_hours, rotate_count, stealth_config')
            .eq('user_id', userId)
            .maybeSingle();

        if (error) {
            const msg = String(error.message || '');
            if (msg.includes('user_queue_states') && (msg.includes('does not exist') || msg.includes('schema cache'))) {
                persistentQueueTableReady = false;
            }
            return;
        }
        if (data) {
            if (!userLoopConfigs.has(userId) && typeof data.loop_hours === 'number') {
                userLoopConfigs.set(userId, Math.max(0, data.loop_hours));
            }
            if (!userRotationConfigs.has(userId) && [1, 3, 5].includes(data.rotate_count)) {
                userRotationConfigs.set(userId, data.rotate_count);
            }
            if (!userStealthConfigs.has(userId) && data.stealth_config && typeof data.stealth_config === 'object') {
                userStealthConfigs.set(userId, sanitizeStealthConfig(data.stealth_config, getDefaultStealthConfig()));
            }
        }
    } catch (e) {}
}

// ================= ANTI-REPEAT-TRIAL & IP/DEVICE GUARD =================

const memFingerprints = new Map(); // userId -> { user_id, username, ip_address, device_id, browser_id, tg_id, tg_phone, updated_at }
const memTrialClaims = [];         // [{ user_id, username, ip_address, device_id, browser_id, tg_id, tg_phone, created_at }]
const blockedIpsMap = new Map();   // ip_address -> { ip_address, reason, blocked_by, created_at }
let trialTablesReady = true;
let trialTableWarned = false;

function normalizeClientIp(raw) {
    if (!raw) return 'unknown';
    let ip = String(raw).split(',')[0].trim();
    if (ip.startsWith('::ffff:')) ip = ip.slice(7);
    if (ip === '::1') ip = '127.0.0.1';
    return ip.slice(0, 64) || 'unknown';
}

function getClientIp(req) {
    const raw = req.headers['cf-connecting-ip']
        || req.headers['x-forwarded-for']
        || req.headers['x-real-ip']
        || req.ip
        || (req.socket && req.socket.remoteAddress)
        || '';
    return normalizeClientIp(raw);
}

function sanitizeFpToken(val) {
    const s = String(val || '').trim().replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 80);
    return s.length >= 6 ? s : '';
}

function getClientFingerprint(req) {
    return {
        ip: getClientIp(req),
        deviceId: sanitizeFpToken(req.headers['x-device-id'] || (req.body && req.body.deviceId)),
        browserId: sanitizeFpToken(req.headers['x-browser-id'] || (req.body && req.body.browserId))
    };
}

function handleTrialTableError(err, ctx) {
    const msg = String((err && err.message) || '');
    if (
        (msg.includes('trial_claims') || msg.includes('user_fingerprints') || msg.includes('blocked_ips')) &&
        (msg.includes('does not exist') || msg.includes('schema cache'))
    ) {
        trialTablesReady = false;
        if (!trialTableWarned) {
            trialTableWarned = true;
            console.warn('⚠️ ยังไม่พบตาราง trial_claims / user_fingerprints / blocked_ips ใน Supabase — ระบบจะป้องกันชั่วคราวใน RAM จนกว่าจะรัน SQL');
        }
        return true;
    }
    if (msg) console.error(`${ctx} error:`, msg);
    return false;
}

async function loadSecurityTablesOnStartup() {
    try {
        const [claimsRes, fpRes, banRes] = await Promise.all([
            supabase.from('trial_claims').select('*').order('created_at', { ascending: false }).limit(5000),
            supabase.from('user_fingerprints').select('*').limit(5000),
            supabase.from('blocked_ips').select('*').limit(5000)
        ]);

        if (claimsRes.error && handleTrialTableError(claimsRes.error, 'load trial_claims')) return;
        if (fpRes.error && handleTrialTableError(fpRes.error, 'load user_fingerprints')) return;
        if (banRes.error && handleTrialTableError(banRes.error, 'load blocked_ips')) return;

        memTrialClaims.length = 0;
        for (const r of (claimsRes.data || [])) memTrialClaims.push(r);

        memFingerprints.clear();
        for (const r of (fpRes.data || [])) {
            if (r && r.user_id) memFingerprints.set(r.user_id, r);
        }

        blockedIpsMap.clear();
        for (const r of (banRes.data || [])) {
            if (r && r.ip_address) blockedIpsMap.set(r.ip_address, r);
        }

        console.log(`🛡️ Anti-Repeat-Trial Guard พร้อมใช้งาน (บันทึกทดลอง ${memTrialClaims.length} รายการ | แบน IP ${blockedIpsMap.size} รายการ)`);
    } catch (e) {
        console.error('loadSecurityTablesOnStartup error:', e.message);
    }
}

function isIpBlocked(ip) {
    if (!ip || ip === 'unknown' || ip === '127.0.0.1') return null;
    return blockedIpsMap.get(ip) || null;
}

async function upsertUserFingerprint(userId, patch = {}) {
    if (!userId) return;
    const prev = memFingerprints.get(userId) || { user_id: userId };
    const merged = {
        user_id: userId,
        username: patch.username || prev.username || null,
        ip_address: (patch.ip_address && patch.ip_address !== 'unknown') ? patch.ip_address : (prev.ip_address || null),
        device_id: patch.device_id || prev.device_id || null,
        browser_id: patch.browser_id || prev.browser_id || null,
        tg_id: patch.tg_id ? String(patch.tg_id) : (prev.tg_id || null),
        tg_phone: patch.tg_phone || prev.tg_phone || null,
        updated_at: new Date().toISOString()
    };
    memFingerprints.set(userId, merged);

    if (!trialTablesReady) return;
    try {
        const { error } = await supabase
            .from('user_fingerprints')
            .upsert(merged, { onConflict: 'user_id' });
        if (error) handleTrialTableError(error, 'upsertUserFingerprint');
    } catch (e) {}
}

function matchTrialAbuseFromList(claims, check, excludeUserId = null) {
    const reasons = [];
    let matchedClaim = null;

    for (const c of claims) {
        if (!c) continue;
        if (excludeUserId && c.user_id === excludeUserId) continue;

        const hits = [];
        if (check.user_id && c.user_id && c.user_id === check.user_id) {
            hits.push('บัญชีนี้เคยทดลองฟรีไปแล้ว');
        }
        if (check.ip_address && check.ip_address !== 'unknown' && c.ip_address && c.ip_address === check.ip_address) {
            hits.push(`IP ซ้ำ (${check.ip_address})`);
        }
        if (check.browser_id && c.browser_id && c.browser_id === check.browser_id) {
            hits.push('เบราว์เซอร์/เครื่องเดิม');
        }
        if (check.device_id && c.device_id && c.device_id === check.device_id) {
            hits.push('ลายนิ้วมืออุปกรณ์ซ้ำ');
        }
        if (check.tg_id && c.tg_id && String(c.tg_id) === String(check.tg_id)) {
            hits.push('บัญชี Telegram ID นี้เคยทดลองแล้ว');
        }
        if (check.tg_phone && c.tg_phone && c.tg_phone === check.tg_phone) {
            hits.push(`เบอร์ Telegram (${check.tg_phone}) เคยทดลองแล้ว`);
        }

        if (hits.length > 0) {
            matchedClaim = c;
            reasons.push(...hits);
            break;
        }
    }

    if (matchedClaim) {
        return {
            eligible: false,
            matchedBy: [...new Set(reasons)],
            previousUser: matchedClaim.username || matchedClaim.user_id || 'ผู้ใช้เดิม',
            claimedAt: matchedClaim.created_at || null
        };
    }
    return { eligible: true, matchedBy: [], previousUser: null, claimedAt: null };
}

async function checkTrialEligibility(check, excludeUserId = null) {
    let claims = memTrialClaims;
    if (trialTablesReady) {
        try {
            const { data, error } = await supabase
                .from('trial_claims')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(5000);
            if (!error && Array.isArray(data)) {
                memTrialClaims.length = 0;
                for (const r of data) memTrialClaims.push(r);
                claims = memTrialClaims;
            } else if (error) {
                handleTrialTableError(error, 'checkTrialEligibility');
            }
        } catch (e) {}
    }
    return matchTrialAbuseFromList(claims, check, excludeUserId);
}

async function recordTrialClaim(record) {
    const cleanRec = {
        user_id: record.user_id,
        username: record.username || null,
        ip_address: (record.ip_address && record.ip_address !== 'unknown') ? record.ip_address : null,
        device_id: record.device_id || null,
        browser_id: record.browser_id || null,
        tg_id: record.tg_id ? String(record.tg_id) : null,
        tg_phone: record.tg_phone || null,
        created_at: new Date().toISOString()
    };

    const existingIdx = memTrialClaims.findIndex(c => c.user_id === cleanRec.user_id);
    if (existingIdx >= 0) {
        memTrialClaims[existingIdx] = {
            ...memTrialClaims[existingIdx],
            username: cleanRec.username || memTrialClaims[existingIdx].username,
            ip_address: cleanRec.ip_address || memTrialClaims[existingIdx].ip_address,
            device_id: cleanRec.device_id || memTrialClaims[existingIdx].device_id,
            browser_id: cleanRec.browser_id || memTrialClaims[existingIdx].browser_id,
            tg_id: cleanRec.tg_id || memTrialClaims[existingIdx].tg_id,
            tg_phone: cleanRec.tg_phone || memTrialClaims[existingIdx].tg_phone
        };
    } else {
        memTrialClaims.unshift(cleanRec);
    }

    if (!trialTablesReady) return;
    try {
        const merged = memTrialClaims.find(c => c.user_id === cleanRec.user_id) || cleanRec;
        const { error } = await supabase
            .from('trial_claims')
            .upsert({
                user_id: merged.user_id,
                username: merged.username,
                ip_address: merged.ip_address,
                device_id: merged.device_id,
                browser_id: merged.browser_id,
                tg_id: merged.tg_id,
                tg_phone: merged.tg_phone
            }, { onConflict: 'user_id' });
        if (error) handleTrialTableError(error, 'recordTrialClaim');
    } catch (e) {}
}

async function blockIpAddress(ip, reason, blockedBy) {
    const cleanIp = normalizeClientIp(ip);
    if (!cleanIp || cleanIp === 'unknown' || cleanIp === '127.0.0.1') {
        throw new Error('ไม่พบ IP Address ที่ถูกต้องสำหรับจำกัดสิทธิ์');
    }
    const row = {
        ip_address: cleanIp,
        reason: reason || 'จำกัด IP โดยผู้ดูแลระบบ (ป้องกันทดลองซ้ำ)',
        blocked_by: blockedBy || 'admin',
        created_at: new Date().toISOString()
    };
    blockedIpsMap.set(cleanIp, row);
    if (trialTablesReady) {
        const { error } = await supabase.from('blocked_ips').upsert(row, { onConflict: 'ip_address' });
        if (error) handleTrialTableError(error, 'blockIpAddress');
    }
    return row;
}

async function unblockIpAddress(ip) {
    const cleanIp = normalizeClientIp(ip);
    blockedIpsMap.delete(cleanIp);
    if (trialTablesReady) {
        const { error } = await supabase.from('blocked_ips').delete().eq('ip_address', cleanIp);
        if (error) handleTrialTableError(error, 'unblockIpAddress');
    }
}

const HUMAN_PROFILES = {
    balanced: {
        key: 'balanced',
        label: 'สมดุล (40–95 วิ + พักเบรก)',
        minSec: 38,
        maxSec: 98,
        meanSec: 62,
        stdSec: 16,
        tailChance: 0.12,
        tailMinAdd: 25,
        tailMaxAdd: 55,
        batchMin: 9,
        batchMax: 14,
        breakMinSec: 140,
        breakMaxSec: 260,
        typingMinMs: 1800,
        typingMaxMs: 4000
    },
    stealth: {
        key: 'stealth',
        label: 'เนียนพิเศษ (50–125 วิ + พักเบรก)',
        minSec: 48,
        maxSec: 130,
        meanSec: 78,
        stdSec: 22,
        tailChance: 0.15,
        tailMinAdd: 30,
        tailMaxAdd: 75,
        batchMin: 7,
        batchMax: 11,
        breakMinSec: 180,
        breakMaxSec: 360,
        typingMinMs: 2500,
        typingMaxMs: 5500
    },
    ultra_safe: {
        key: 'ultra_safe',
        label: 'เซฟบัญชีใหม่ (80–170 วิ + พักเบรกถี่)',
        minSec: 78,
        maxSec: 175,
        meanSec: 115,
        stdSec: 28,
        tailChance: 0.18,
        tailMinAdd: 40,
        tailMaxAdd: 95,
        batchMin: 5,
        batchMax: 8,
        breakMinSec: 270,
        breakMaxSec: 520,
        typingMinMs: 3200,
        typingMaxMs: 6800
    }
};

function getDefaultStealthConfig() {
    return {
        humanMode: 'stealth',
        hideForward: true,
        quietHours: false,
        shuffleGroups: true,
        autoSkipBadGroups: true
    };
}

function getUserStealthConfig(userId) {
    const saved = userStealthConfigs.get(userId);
    return { ...getDefaultStealthConfig(), ...(saved || {}) };
}

function sanitizeStealthConfig(input, current) {
    const base = { ...getDefaultStealthConfig(), ...(current || {}) };
    if (input && typeof input.humanMode === 'string' && HUMAN_PROFILES[input.humanMode]) {
        base.humanMode = input.humanMode;
    }
    if (input && typeof input.hideForward === 'boolean') {
        base.hideForward = input.hideForward;
    }
    if (input && typeof input.quietHours === 'boolean') {
        base.quietHours = input.quietHours;
    }
    if (input && typeof input.shuffleGroups === 'boolean') {
        base.shuffleGroups = input.shuffleGroups;
    }
    if (input && typeof input.autoSkipBadGroups === 'boolean') {
        base.autoSkipBadGroups = input.autoSkipBadGroups;
    }
    return base;
}

function randInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function gaussianRandom() {
    let u = 0;
    let v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
}

// สุ่มเวลาแบบระฆังคว่ำ (Bell-Curve) + โอกาสหยุดคิด/ตอบแชท (Long-Tail) ให้ไม่เป็นแพตเทิร์นบอท
function getHumanDelaySeconds(modeKey = 'stealth', lastDelaySec = 0) {
    const profile = HUMAN_PROFILES[modeKey] || HUMAN_PROFILES.stealth;
    let delay = Math.round(profile.meanSec + gaussianRandom() * profile.stdSec);
    delay = Math.max(profile.minSec, Math.min(profile.maxSec, delay));

    // โอกาส 12–18% ที่คนจริงจะเผลอพักสายตาหรือตอบแชทแทรก
    if (Math.random() < profile.tailChance) {
        delay += randInt(profile.tailMinAdd, profile.tailMaxAdd);
    }

    // ป้องกันเลขใกล้เคียงกับรอบก่อนหน้าเกินไป
    if (lastDelaySec > 0 && Math.abs(delay - lastDelaySec) < 5) {
        delay += randInt(6, 14);
    }
    return delay;
}

function shuffleArray(items) {
    const arr = [...items];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

// คำนวณเวลาพักช่วงดึกตามเวลาไทย (UTC+7): 01:00 - 07:00 น. + สุ่มเวลาตื่น 5-25 นาที
function getQuietHoursWaitSeconds(startHour = 1, endHour = 7) {
    const bkk = new Date(Date.now() + 7 * 3600 * 1000);
    const h = bkk.getUTCHours();
    const m = bkk.getUTCMinutes();
    const s = bkk.getUTCSeconds();

    if (h >= startHour && h < endHour) {
        const currentSecOfDay = h * 3600 + m * 60 + s;
        const wakeBaseSec = endHour * 3600;
        const wakeJitterSec = randInt(300, 1500); // ตื่นสุ่มช่วง 07:05 - 07:25 น.
        return Math.max(60, (wakeBaseSec - currentSecOfDay) + wakeJitterSec);
    }
    return 0;
}

function parseFloodWaitSeconds(err) {
    if (!err) return null;
    if (typeof err.seconds === 'number' && err.seconds > 0) return err.seconds;
    const msg = String(err.message || err.errorMessage || '');
    const m1 = msg.match(/FLOOD_WAIT_(\d+)/i);
    if (m1) return parseInt(m1[1], 10);
    const m2 = msg.match(/wait of (\d+) seconds/i);
    if (m2) return parseInt(m2[1], 10);
    return null;
}

function parseSlowModeSeconds(err) {
    const msg = String((err && (err.message || err.errorMessage)) || '');
    const m = msg.match(/SLOWMODE_WAIT_(\d+)/i);
    return m ? parseInt(m[1], 10) : null;
}

function classifySendError(errMsg, slowModeSec) {
    const raw = String(errMsg || '');
    const upper = raw.toUpperCase();

    if (upper.includes('CHAT_WRITE_FORBIDDEN')) {
        return { isPermanent: true, reason: 'กลุ่มปิดสิทธิ์ส่งข้อความ' };
    }
    if (upper.includes('USER_BANNED_IN_CHANNEL')) {
        return { isPermanent: true, reason: 'บัญชีถูกจำกัดสิทธิ์/โดนแบนในกลุ่ม' };
    }
    if (upper.includes('CHANNEL_PRIVATE')) {
        return { isPermanent: true, reason: 'กลุ่มส่วนตัวหรือบัญชีถูกนำออกจากกลุ่มแล้ว' };
    }
    if (upper.includes('CHAT_RESTRICTED')) {
        return { isPermanent: true, reason: 'กลุ่มถูกจำกัดสิทธิ์โดย Telegram' };
    }
    if (upper.includes('CHAT_ADMIN_REQUIRED')) {
        return { isPermanent: true, reason: 'กลุ่มอนุญาตเฉพาะแอดมินส่งข้อความ' };
    }
    if (
        upper.includes('CHAT_SEND_MEDIA_FORBIDDEN') ||
        upper.includes('CHAT_SEND_PLAIN_FORBIDDEN') ||
        upper.includes('CHAT_SEND_GIFS_FORBIDDEN') ||
        upper.includes('CHAT_SEND_STICKERS_FORBIDDEN') ||
        upper.includes('CHAT_FORWARDS_RESTRICTED')
    ) {
        return { isPermanent: true, reason: 'กลุ่มไม่อนุญาตให้ส่งข้อความ/สื่อรูปแบบนี้' };
    }
    if (
        upper.includes('PEER_ID_INVALID') ||
        upper.includes('CHANNEL_INVALID') ||
        upper.includes('CHAT_ID_INVALID') ||
        upper.includes('INPUT_USER_DEACTIVATED')
    ) {
        return { isPermanent: true, reason: 'ไม่พบห้องกลุ่มหรือกลุ่มถูกลบไปแล้ว' };
    }
    if (slowModeSec) {
        return { isPermanent: false, reason: `กลุ่มติด Slow Mode (${slowModeSec} วิ) • ข้ามไปกลุ่มถัดไป` };
    }
    return { isPermanent: false, reason: raw || 'ส่งไม่สำเร็จ' };
}

function recordFailedGroup(userId, groupId, groupName, reason, isPermanent) {
    if (!userFailedGroups.has(userId)) {
        userFailedGroups.set(userId, new Map());
    }
    userFailedGroups.get(userId).set(String(groupId), {
        group_id: String(groupId),
        group_name: groupName || 'กลุ่มไม่มีชื่อ',
        reason: reason || 'ส่งไม่สำเร็จ',
        permanent: Boolean(isPermanent),
        at: new Date().toISOString()
    });
}

function clearFailedGroup(userId, groupId) {
    const map = userFailedGroups.get(userId);
    if (map) map.delete(String(groupId));
}

async function getCurrentlySelectedFailedGroups(userId) {
    const { data: selectedGroups, error: grpErr } = await supabase
        .from('groups')
        .select('id, group_id, group_name')
        .eq('user_id', userId)
        .eq('is_selected', true);

    if (grpErr) throw grpErr;
    if (!selectedGroups || selectedGroups.length === 0) return [];

    const byId = new Map(selectedGroups.map(g => [String(g.group_id), g]));
    const byName = new Map(selectedGroups.map(g => [(g.group_name || '').trim(), g]));
    const foundMap = new Map();

    // 1) ดึงจากหน่วยความจำรอบล่าสุด
    const memMap = userFailedGroups.get(userId);
    if (memMap) {
        for (const [gid, info] of memMap.entries()) {
            const grp = byId.get(String(gid));
            if (grp) {
                foundMap.set(String(grp.group_id), {
                    id: grp.id,
                    group_id: grp.group_id,
                    group_name: grp.group_name,
                    reason: info.reason,
                    permanent: info.permanent
                });
            }
        }
    }

    // 2) ตรวจสอบย้อนหลังจาก execution_logs (เผื่อรีสตาร์ทเซิร์ฟเวอร์)
    const { data: recentLogs } = await supabase
        .from('execution_logs')
        .select('group_name, status, message, created_at')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(120);

    const latestStatusByName = new Map();
    for (const log of (recentLogs || [])) {
        const gName = (log.group_name || '').trim();
        if (!gName || latestStatusByName.has(gName)) continue;
        latestStatusByName.set(gName, log);
    }

    for (const [gName, log] of latestStatusByName.entries()) {
        if (log.status !== 'error') continue;
        const msg = String(log.message || '');
        // ข้าม Error ชั่วคราวจากระบบเครือข่ายหรือ FloodWait ไม่ถือว่าเป็นกลุ่มเสีย
        if (
            msg.includes('FloodWait') ||
            msg.includes('FLOOD') ||
            msg.includes('TIMEOUT') ||
            msg.includes('DISCONNECTED') ||
            msg.includes('หยุดชั่วคราว')
        ) {
            continue;
        }
        const grp = byName.get(gName);
        if (grp && !foundMap.has(String(grp.group_id))) {
            foundMap.set(String(grp.group_id), {
                id: grp.id,
                group_id: grp.group_id,
                group_name: grp.group_name,
                reason: msg.replace(/^\[รอบ \d+\] ส่งไม่สำเร็จ:\s*/, ''),
                permanent: msg.includes('ปิดสิทธิ์') || msg.includes('จำกัดสิทธิ์') || msg.includes('โดนแบน') || msg.includes('ไม่พบห้อง')
            });
        }
    }

    return Array.from(foundMap.values());
}

async function setAccountOnlineStatus(client, isOnline) {
    try {
        await client.invoke(new Api.account.UpdateStatus({ offline: !isOnline }));
    } catch (e) {}
}

async function simulateHumanBeforeSend(client, groupId, profile, queueState) {
    try {
        await setAccountOnlineStatus(client, true);
        const peer = await client.getInputEntity(groupId);
        await client.invoke(
            new Api.messages.SetTyping({
                peer,
                action: new Api.SendMessageTypingAction()
            })
        );
    } catch (e) {}

    const dwellMs = randInt(profile.typingMinMs, profile.typingMaxMs);
    const stepMs = 400;
    let waited = 0;
    while (waited < dwellMs && queueState.isRunning) {
        const chunk = Math.min(stepMs, dwellMs - waited);
        await new Promise(r => setTimeout(r, chunk));
        waited += chunk;
    }
}

async function sleepInterruptible(seconds, queueState, extraCheckFn = null) {
    queueState.nextDelay = seconds;
    for (let s = seconds; s > 0; s--) {
        if (!queueState.isRunning) return false;
        if (extraCheckFn && extraCheckFn() === false) return false;
        queueState.nextDelay = s;
        await new Promise(r => setTimeout(r, 1000));
    }
    queueState.nextDelay = 0;
    return queueState.isRunning;
}

function pushAdminNotification(title, detail) {
    const item = {
        id: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        title,
        detail,
        created_at: new Date().toISOString()
    };
    adminNotifications.unshift(item);
    if (adminNotifications.length > 50) adminNotifications.length = 50;

    if (ADMIN_TG_BOT_TOKEN && ADMIN_TG_CHAT_ID) {
        const msg = `🔔 *${title}*\n${detail}\n🕒 ${new Date().toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' })}`;
        fetch(`https://api.telegram.org/bot${ADMIN_TG_BOT_TOKEN}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: ADMIN_TG_CHAT_ID,
                text: msg,
                parse_mode: 'Markdown'
            })
        }).catch(() => {});
    }
}

const randomDelay = (min = 35, max = 85) => {
    return Math.floor(Math.random() * (max - min + 1) + min) * 1000;
};

async function getLatestSavedPosts(client) {
    let allMsgs = [];

    try {
        const regularMsgs = await client.getMessages('me', { limit: 60 });
        if (regularMsgs && regularMsgs.length > 0) {
            allMsgs.push(...regularMsgs);
        }
    } catch (e) {}

    try {
        const savedDialogs = await client.invoke(
            new Api.messages.GetSavedDialogs({
                offsetDate: 0,
                offsetId: 0,
                offsetPeer: new Api.InputPeerEmpty(),
                limit: 25,
                hash: 0
            })
        );
        if (savedDialogs && savedDialogs.messages && savedDialogs.messages.length > 0) {
            allMsgs.push(...savedDialogs.messages);
        }
    } catch (e) {}

    try {
        const searchRes = await client.invoke(
            new Api.messages.Search({
                peer: new Api.InputPeerSelf(),
                q: '',
                filter: new Api.InputMessagesFilterEmpty(),
                minDate: 0,
                maxDate: 0,
                offsetId: 0,
                addOffset: 0,
                limit: 60,
                maxId: 0,
                minId: 0,
                hash: 0
            })
        );
        if (searchRes && searchRes.messages && searchRes.messages.length > 0) {
            allMsgs.push(...searchRes.messages);
        }
    } catch (e) {}

    const uniqueMap = new Map();
    for (const m of allMsgs) {
        if (m && m.className === 'Message' && ((m.message && m.message.trim().length > 0) || m.media)) {
            uniqueMap.set(m.id, m);
        }
    }

    // รวมข้อความที่มี groupedId เดียวกันให้เป็น 1 โพสต์อัลบั้ม (รองรับหลายรูป/วิดีโอในโพสต์เดียว)
    const unitMap = new Map();
    for (const m of uniqueMap.values()) {
        const gid = m.groupedId ? String(m.groupedId) : '';
        const unitKey = gid ? `album_${gid}` : `msg_${m.id}`;

        if (!unitMap.has(unitKey)) {
            unitMap.set(unitKey, {
                id: unitKey,
                groupedId: gid || null,
                items: []
            });
        }
        unitMap.get(unitKey).items.push(m);
    }

    const postUnits = [];
    for (const unit of unitMap.values()) {
        // เรียง ID น้อย -> มาก เพื่อให้ลำดับรูปภาพในอัลบั้มตรงกับต้นฉบับ 100%
        unit.items.sort((a, b) => a.id - b.id);
        const ids = unit.items.map(x => x.id);
        const captions = unit.items
            .map(x => (x.message && x.message.trim()) ? x.message.trim() : '')
            .filter(Boolean);
        const latestDate = Math.max(...unit.items.map(x => x.date || 0));
        const latestId = Math.max(...ids);
        const mediaCount = unit.items.filter(x => Boolean(x.media)).length;

        postUnits.push({
            id: unit.id,
            ids,
            isAlbum: ids.length > 1,
            mediaCount,
            message: captions.join('\n'),
            date: latestDate,
            latestId
        });
    }

    return postUnits.sort((a, b) => {
        if ((b.date || 0) !== (a.date || 0)) {
            return (b.date || 0) - (a.date || 0);
        }
        return b.latestId - a.latestId;
    });
}

async function getActiveTelegramAccount(userId) {
    const { data, error } = await supabase
        .from('accounts')
        .select('*')
        .eq('user_id', userId)
        .eq('is_active', true)
        .order('updated_at', { ascending: false })
        .limit(1);

    if (error) throw error;
    return (data && data.length > 0) ? data[0] : null;
}

// ================= PER-PHONE GROUP SELECTION & ACCOUNT PROFILES =================

const memAccountProfiles = new Map(); // `${userId}::${phone}` -> profile row
const userProfileLocks = new Map();   // userId -> Promise chain (ป้องกัน race condition เวลาติ๊กกลุ่มรัวๆ หรือสลับบัญชี)
const activeGroupsOwnerPhone = new Map(); // userId -> normalized phone ที่เป็นเจ้าของข้อมูลในตาราง groups ตอนนี้
let profilesTableReady = true;
let profilesTableRetryAfter = 0;
let profilesTableWarned = false;

function runWithUserProfileLock(userId, fn) {
    const prev = userProfileLocks.get(userId) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => fn());
    userProfileLocks.set(userId, next);
    next.finally(() => {
        if (userProfileLocks.get(userId) === next) {
            userProfileLocks.delete(userId);
        }
    });
    return next;
}

function canUseProfilesTable() {
    if (profilesTableReady) return true;
    if (Date.now() >= profilesTableRetryAfter) {
        profilesTableReady = true;
        return true;
    }
    return false;
}

function handleProfilesTableError(err, ctx) {
    const msg = String((err && err.message) || '');
    if (msg.includes('telegram_account_profiles') && (msg.includes('does not exist') || msg.includes('schema cache'))) {
        profilesTableReady = false;
        profilesTableRetryAfter = Date.now() + 60 * 1000; // ลองเช็กใหม่อัตโนมัติทุก 60 วิ เผื่อผู้ใช้เพิ่งรัน SQL
        if (!profilesTableWarned) {
            profilesTableWarned = true;
            console.warn('⚠️ ยังไม่พบตาราง telegram_account_profiles ใน Supabase — ระบบจะจำการติ๊กกลุ่มแยกตามเบอร์ชั่วคราวใน RAM จนกว่าจะรัน SQL');
        }
        return true;
    }
    if (msg) console.error(`${ctx} error:`, msg);
    return false;
}

function profileKey(userId, phone) {
    return `${userId}::${normalizePhoneNumber(phone)}`;
}

async function loadUserAccountProfiles(userId) {
    const resultMap = new Map();

    // 1) ดึงจาก RAM cache ก่อน
    for (const [k, v] of memAccountProfiles.entries()) {
        if (k.startsWith(`${userId}::`)) {
            resultMap.set(v.phone, { ...v });
        }
    }

    // 2) ดึงจาก Supabase (ถ้ามีตาราง หรือครบเวลารีเช็ก)
    if (canUseProfilesTable()) {
        try {
            const { data, error } = await supabase
                .from('telegram_account_profiles')
                .select('*')
                .eq('user_id', userId)
                .order('updated_at', { ascending: false });

            if (error) {
                handleProfilesTableError(error, 'loadUserAccountProfiles');
            } else if (Array.isArray(data)) {
                profilesTableReady = true;
                for (const row of data) {
                    const normPhone = normalizePhoneNumber(row.phone);
                    if (!normPhone) continue;
                    const normalizedRow = {
                        user_id: userId,
                        phone: normPhone,
                        first_name: row.first_name || 'Telegram User',
                        session_string: row.session_string || null,
                        selected_group_ids: Array.isArray(row.selected_group_ids) ? [...new Set(row.selected_group_ids.map(String))] : [],
                        groups_snapshot: Array.isArray(row.groups_snapshot) ? row.groups_snapshot : [],
                        updated_at: row.updated_at || new Date().toISOString()
                    };
                    resultMap.set(normPhone, normalizedRow);
                    memAccountProfiles.set(profileKey(userId, normPhone), normalizedRow);
                }
            }
        } catch (e) {}
    }

    return Array.from(resultMap.values()).sort((a, b) => new Date(b.updated_at || 0) - new Date(a.updated_at || 0));
}

async function getPhoneProfile(userId, rawPhone) {
    const phone = normalizePhoneNumber(rawPhone);
    if (!userId || !phone) return null;
    const profiles = await loadUserAccountProfiles(userId);
    return profiles.find(p => p.phone === phone) || null;
}

async function upsertPhoneProfile(userId, rawPhone, patch = {}) {
    const phone = normalizePhoneNumber(rawPhone);
    if (!userId || !phone) return null;

    const existing = await getPhoneProfile(userId, phone);
    const merged = {
        user_id: userId,
        phone,
        first_name: (typeof patch.first_name === 'string' && patch.first_name.trim())
            ? patch.first_name.trim()
            : ((existing && existing.first_name) || 'Telegram User'),
        session_string: typeof patch.session_string !== 'undefined'
            ? patch.session_string
            : ((existing && existing.session_string) || null),
        selected_group_ids: Array.isArray(patch.selected_group_ids)
            ? [...new Set(patch.selected_group_ids.map(String))]
            : ((existing && Array.isArray(existing.selected_group_ids)) ? existing.selected_group_ids : []),
        groups_snapshot: Array.isArray(patch.groups_snapshot)
            ? patch.groups_snapshot
            : ((existing && Array.isArray(existing.groups_snapshot)) ? existing.groups_snapshot : []),
        updated_at: new Date().toISOString()
    };

    memAccountProfiles.set(profileKey(userId, phone), merged);

    if (canUseProfilesTable()) {
        try {
            const { error } = await supabase
                .from('telegram_account_profiles')
                .upsert(merged, { onConflict: 'user_id,phone' });
            if (error) handleProfilesTableError(error, 'upsertPhoneProfile');
            else profilesTableReady = true;
        } catch (e) {}
    }

    return merged;
}

async function deletePhoneProfile(userId, rawPhone) {
    const phone = normalizePhoneNumber(rawPhone);
    if (!userId || !phone) return;
    memAccountProfiles.delete(profileKey(userId, phone));
    if (canUseProfilesTable()) {
        try {
            const { error } = await supabase
                .from('telegram_account_profiles')
                .delete()
                .eq('user_id', userId)
                .eq('phone', phone);
            if (error) handleProfilesTableError(error, 'deletePhoneProfile');
        } catch (e) {}
    }
}

function extractDialogFilterTitle(filter) {
    if (!filter) return '';
    if (typeof filter.title === 'string') return filter.title.trim();
    if (filter.title && typeof filter.title.text === 'string') return filter.title.text.trim();
    return '';
}

function resolvePeerToGroupId(peer, entityKeyToGroupId) {
    if (!peer) return null;
    if (peer.channelId !== undefined && peer.channelId !== null) {
        const cid = String(peer.channelId).replace(/^-100|^-/, '');
        if (!cid) return null;
        return (entityKeyToGroupId && entityKeyToGroupId.get(`channel:${cid}`)) || `-100${cid}`;
    }
    if (peer.chatId !== undefined && peer.chatId !== null) {
        const cid = String(peer.chatId).replace(/^-/, '');
        if (!cid) return null;
        return (entityKeyToGroupId && entityKeyToGroupId.get(`chat:${cid}`)) || `-${cid}`;
    }
    return null;
}

async function fetchTelegramGroupFoldersMap(client, groupMetaMap, entityKeyToGroupId) {
    const foldersByGroupId = new Map();
    const folderSummaryList = [];

    try {
        const filtersRes = await client.invoke(new Api.messages.GetDialogFilters());
        const rawFilters = Array.isArray(filtersRes)
            ? filtersRes
            : (filtersRes && Array.isArray(filtersRes.filters) ? filtersRes.filters : []);

        let orderIdx = 0;
        for (const f of rawFilters) {
            if (!f) continue;
            const cls = String(f.className || '');
            if (cls === 'DialogFilterDefault') continue;

            const fid = Number(f.id);
            const title = extractDialogFilterTitle(f);
            if (!fid || !title) continue;
            const emoticon = typeof f.emoticon === 'string' ? f.emoticon.trim() : '';

            const explicitIncluded = new Set();
            const explicitExcluded = new Set();

            for (const p of (Array.isArray(f.pinnedPeers) ? f.pinnedPeers : [])) {
                const gid = resolvePeerToGroupId(p, entityKeyToGroupId);
                if (gid) explicitIncluded.add(gid);
            }
            for (const p of (Array.isArray(f.includePeers) ? f.includePeers : [])) {
                const gid = resolvePeerToGroupId(p, entityKeyToGroupId);
                if (gid) explicitIncluded.add(gid);
            }
            for (const p of (Array.isArray(f.excludePeers) ? f.excludePeers : [])) {
                const gid = resolvePeerToGroupId(p, entityKeyToGroupId);
                if (gid) explicitExcluded.add(gid);
            }

            const folderMeta = {
                id: fid,
                title: title.slice(0, 64),
                emoticon: emoticon.slice(0, 12),
                order: orderIdx++
            };

            let matchedCount = 0;
            for (const [gid, meta] of groupMetaMap.entries()) {
                if (explicitExcluded.has(gid)) continue;

                let inFolder = false;
                if (explicitIncluded.has(gid)) {
                    inFolder = true;
                } else if (f.groups === true) {
                    const skipArchived = Boolean(f.excludeArchived && meta.isArchived);
                    const skipMuted = Boolean(f.excludeMuted && meta.isMuted);
                    const skipRead = Boolean(f.excludeRead && !meta.isUnread);
                    if (!skipArchived && !skipMuted && !skipRead) {
                        inFolder = true;
                    }
                }

                if (inFolder) {
                    matchedCount++;
                    if (!foldersByGroupId.has(gid)) foldersByGroupId.set(gid, []);
                    foldersByGroupId.get(gid).push(folderMeta);
                }
            }

            if (matchedCount > 0) {
                folderSummaryList.push({ ...folderMeta, count: matchedCount });
            }
        }
    } catch (err) {
        console.warn('fetchTelegramGroupFoldersMap warning:', err.message);
    }

    return { foldersByGroupId, folderSummaryList };
}

function buildFoldersPayloadFromProfile(groups, profile) {
    const foldersByGroupId = new Map();
    if (profile && Array.isArray(profile.groups_snapshot)) {
        for (const item of profile.groups_snapshot) {
            if (item && item.group_id && Array.isArray(item.folders) && item.folders.length > 0) {
                foldersByGroupId.set(String(item.group_id), item.folders);
            }
        }
    }

    const folderStatsMap = new Map();
    const enrichedGroups = (groups || []).map(g => {
        const gid = String(g.group_id);
        const gFolders = foldersByGroupId.get(gid) || [];
        for (const f of gFolders) {
            if (!f || !f.title) continue;
            const fKey = String(f.id || f.title);
            if (!folderStatsMap.has(fKey)) {
                folderStatsMap.set(fKey, {
                    id: fKey,
                    title: String(f.title),
                    emoticon: String(f.emoticon || ''),
                    order: typeof f.order === 'number' ? f.order : 999,
                    totalCount: 0,
                    selectedCount: 0
                });
            }
            const stat = folderStatsMap.get(fKey);
            stat.totalCount++;
            if (g.is_selected === true) stat.selectedCount++;
        }
        return {
            ...g,
            folders: gFolders.map(f => ({
                id: String(f.id || f.title),
                title: String(f.title || ''),
                emoticon: String(f.emoticon || '')
            }))
        };
    });

    const foldersList = Array.from(folderStatsMap.values())
        .sort((a, b) => (a.order - b.order) || a.title.localeCompare(b.title));

    return { enrichedGroups, foldersList };
}

async function snapshotActiveAccountGroups(userId, explicitAccount = null) {
    return runWithUserProfileLock(userId, async () => {
        try {
            const account = explicitAccount || await getActiveTelegramAccount(userId);
            if (!account || !account.phone) return null;
            const normPhone = normalizePhoneNumber(account.phone);
            if (!normPhone) return null;

            const { data: rows, error } = await supabase
                .from('groups')
                .select('group_id, group_name, is_selected')
                .eq('user_id', userId)
                .order('group_name', { ascending: true });

            if (error) throw error;

            const allRows = rows || [];
            // ถ้าตาราง groups ว่างเปล่า แต่โปรไฟล์เบอร์นี้เคยมีข้อมูลเก็บไว้ ให้ไม่เขียนทับด้วยลิสต์ว่าง (ยกเว้นกรณีลบกลุ่มหมดจริงผ่าน sync)
            const existingProf = await getPhoneProfile(userId, normPhone);
            if (allRows.length === 0 && existingProf && existingProf.groups_snapshot && existingProf.groups_snapshot.length > 0) {
                return await upsertPhoneProfile(userId, normPhone, {
                    first_name: account.first_name || existingProf.first_name || 'Telegram User',
                    session_string: account.session_string || existingProf.session_string || null
                });
            }

            // รักษาข้อมูลโฟลเดอร์ Telegram เดิมของแต่ละกลุ่มไว้ไม่ให้หายเวลาติ๊ก/ยกเลิกกลุ่ม
            const prevFoldersByGroup = new Map();
            if (existingProf && Array.isArray(existingProf.groups_snapshot)) {
                for (const item of existingProf.groups_snapshot) {
                    if (item && item.group_id && Array.isArray(item.folders) && item.folders.length > 0) {
                        prevFoldersByGroup.set(String(item.group_id), item.folders);
                    }
                }
            }

            const selectedIds = allRows.filter(g => g.is_selected === true).map(g => String(g.group_id));
            const snapshot = allRows.map(g => {
                const gid = String(g.group_id);
                const folders = prevFoldersByGroup.get(gid) || [];
                return folders.length > 0
                    ? { group_id: gid, group_name: g.group_name || 'กลุ่มไม่มีชื่อ', folders }
                    : { group_id: gid, group_name: g.group_name || 'กลุ่มไม่มีชื่อ' };
            });

            activeGroupsOwnerPhone.set(userId, normPhone);

            return await upsertPhoneProfile(userId, normPhone, {
                first_name: account.first_name || 'Telegram User',
                session_string: account.session_string || undefined,
                selected_group_ids: selectedIds,
                groups_snapshot: snapshot
            });
        } catch (e) {
            console.error('snapshotActiveAccountGroups error:', e.message);
            return null;
        }
    });
}

async function getSavedSelectedGroupSet(userId, rawPhone) {
    const profile = await getPhoneProfile(userId, rawPhone);
    if (!profile || !Array.isArray(profile.selected_group_ids)) return new Set();
    return new Set(profile.selected_group_ids.map(String));
}

async function replaceActiveAccountInDB(userId, { phone, session_string, first_name }) {
    const normPhone = normalizePhoneNumber(phone);
    await supabase.from('accounts').delete().eq('user_id', userId);
    const { error: insErr } = await supabase
        .from('accounts')
        .insert({
            user_id: userId,
            phone: normPhone,
            session_string,
            first_name: first_name || 'Telegram User',
            is_active: true,
            updated_at: new Date()
        });
    if (insErr) throw insErr;
}

async function restoreGroupsFromPhoneProfile(userId, profile) {
    await supabase.from('groups').delete().eq('user_id', userId);
    if (profile && profile.phone) {
        activeGroupsOwnerPhone.set(userId, normalizePhoneNumber(profile.phone));
    }
    if (!profile || !Array.isArray(profile.groups_snapshot) || profile.groups_snapshot.length === 0) {
        return { total: 0, selected: 0 };
    }

    const selectedSet = new Set((profile.selected_group_ids || []).map(String));
    const nowIso = new Date().toISOString();
    const toInsert = [];
    const seen = new Set();

    for (const item of profile.groups_snapshot) {
        const gid = item && item.group_id ? String(item.group_id) : '';
        if (!gid || seen.has(gid)) continue;
        seen.add(gid);
        toInsert.push({
            user_id: userId,
            group_id: gid,
            group_name: (item.group_name || 'กลุ่มไม่มีชื่อ').slice(0, 200),
            is_selected: selectedSet.has(gid),
            last_sent_at: null,
            updated_at: nowIso
        });
    }

    if (toInsert.length > 0) {
        for (let i = 0; i < toInsert.length; i += 200) {
            const chunk = toInsert.slice(i, i + 200);
            const { error } = await supabase
                .from('groups')
                .upsert(chunk, { onConflict: 'user_id,group_id' });
            if (error) throw error;
        }
    }

    return {
        total: toInsert.length,
        selected: toInsert.filter(g => g.is_selected).length
    };
}

app.post('/api/auth/register-pending', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    const isNewRegistration = Boolean(req.body && req.body.isNewRegistration);
    const fp = getClientFingerprint(req);
    const uname = (req.user.email || '').split('@')[0];

    await upsertUserFingerprint(userId, {
        username: uname,
        ip_address: fp.ip,
        device_id: fp.deviceId,
        browser_id: fp.browserId,
        tg_id: req.user.user_metadata && req.user.user_metadata.tg_id
    });

    const ipBan = !req.isAdmin ? isIpBlocked(fp.ip) : null;
    if (ipBan) {
        return res.status(403).json({
            success: false,
            error: `เครือข่าย (IP: ${fp.ip}) ถูกจำกัดสิทธิ์การใช้งาน (${ipBan.reason || 'ป้องกันการทดลองซ้ำ'}) กรุณาติดต่อผู้ดูแล @huimin168`
        });
    }

    try {
        const { data: existing } = await supabase
            .from('licenses')
            .select('user_id, is_active, plan_type')
            .eq('user_id', userId)
            .maybeSingle();

        if (isNewRegistration || !existing || existing.plan_type === 'PENDING_APPROVAL' || !existing.is_active) {
            await supabase
                .from('licenses')
                .upsert({
                    user_id: userId,
                    is_active: false,
                    plan_type: 'PENDING_APPROVAL',
                    expire_at: new Date(0).toISOString()
                }, { onConflict: 'user_id' });

            const trialChk = await checkTrialEligibility({
                user_id: userId,
                ip_address: fp.ip,
                device_id: fp.deviceId,
                browser_id: fp.browserId
            });
            const dupTag = !trialChk.eligible
                ? ` ⚠️ [พบประวัติเคยทดลองซ้ำ: ${trialChk.matchedBy.join(', ')} | เดิม: ${trialChk.previousUser}]`
                : '';
            pushAdminNotification('มีสมาชิกสมัครใหม่', `Username: ${uname} | IP: ${fp.ip}${dupTag}`);
        }

        return res.json({ success: true, message: 'บันทึกสถานะรออนุมัติเรียบร้อย' });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// ================= TELEGRAM MINI APP 1-CLICK AUTH =================

function verifyTelegramInitData(initData, botToken) {
    if (!initData || !botToken) return null;

    const params = new URLSearchParams(initData);
    const receivedHash = params.get('hash');
    if (!receivedHash || !/^[0-9a-f]{64}$/i.test(receivedHash)) return null;

    // ตรวจอายุข้อมูลไม่เกิน 24 ชม. กันการนำ Token เก่ามาใช้ซ้ำ
    const authDate = parseInt(params.get('auth_date') || '0', 10);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!authDate || Math.abs(nowSec - authDate) > 86400) {
        return null;
    }

    params.delete('hash');
    const dataCheckString = Array.from(params.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join('\n');

    const secretKey = crypto
        .createHmac('sha256', 'WebAppData')
        .update(botToken)
        .digest();

    const calculatedHash = crypto
        .createHmac('sha256', secretKey)
        .update(dataCheckString)
        .digest('hex');

    const calcBuf = Buffer.from(calculatedHash, 'hex');
    const recvBuf = Buffer.from(receivedHash, 'hex');
    if (calcBuf.length !== recvBuf.length || !crypto.timingSafeEqual(calcBuf, recvBuf)) {
        return null;
    }

    const userStr = params.get('user');
    if (!userStr) return null;

    try {
        const tgUser = JSON.parse(userStr);
        return tgUser && tgUser.id ? tgUser : null;
    } catch (e) {
        return null;
    }
}

app.post('/api/auth/telegram-miniapp', async (req, res) => {
    const { initData } = req.body || {};

    if (!MINIAPP_BOT_TOKEN) {
        return res.status(500).json({
            success: false,
            error: 'ยังไม่ได้ตั้งค่า MINIAPP_BOT_TOKEN ใน Render Environment Variables'
        });
    }

    const tgUser = verifyTelegramInitData(initData, MINIAPP_BOT_TOKEN);
    if (!tgUser) {
        return res.status(401).json({
            success: false,
            error: 'ตรวจสอบข้อมูลบัญชี Telegram ไม่ผ่าน หรือเซสชันหมดอายุ กรุณาปิดแล้วเปิดมินิแอพใหม่'
        });
    }

    const tgId = String(tgUser.id);
    const rawTgUsername = (tgUser.username || '').toLowerCase().replace(/[^a-z0-9._-]/g, '');
    const tgDisplayName = [tgUser.first_name, tgUser.last_name].filter(Boolean).join(' ').trim();

    try {
        // ค้นหาว่าบัญชี Telegram นี้เคยผูกไว้กับยูสเซอร์ใน Supabase แล้วหรือยัง
        const { data: usersData, error: listErr } = await supabase.auth.admin.listUsers({ perPage: 1000 });
        if (listErr) throw listErr;

        const allUsers = usersData.users || [];
        let targetUser = allUsers.find(
            u => (u.user_metadata && String(u.user_metadata.tg_id) === tgId) ||
                 (u.email || '').toLowerCase() === `tg${tgId}@teleauto.app`
        );

        let isNewUser = false;

        if (!targetUser) {
            // เลือกชื่อผู้ใช้จาก @username ของ Telegram (ถ้าซ้ำหรือไม่มีจะใช้ tg<ID> แทน)
            let chosenUsername = rawTgUsername.length >= 3 ? rawTgUsername : `tg${tgId}`;
            const emailTaken = allUsers.some(
                u => (u.email || '').toLowerCase() === `${chosenUsername}@teleauto.app`
            );
            if (emailTaken) {
                chosenUsername = `tg${tgId}`;
            }

            const targetEmail = `${chosenUsername}@teleauto.app`;
            const randomPassword = crypto.randomBytes(24).toString('hex');

            const { data: created, error: createErr } = await supabase.auth.admin.createUser({
                email: targetEmail,
                password: randomPassword,
                email_confirm: true,
                user_metadata: {
                    tg_id: tgId,
                    tg_username: tgUser.username || '',
                    tg_first_name: tgDisplayName,
                    auth_provider: 'telegram_miniapp'
                }
            });

            if (createErr) throw createErr;
            targetUser = created.user;
            isNewUser = true;

            // บันทึกสถานะรออนุมัติสิทธิ์และแจ้งเตือนแอดมิน
            await supabase
                .from('licenses')
                .upsert({
                    user_id: targetUser.id,
                    is_active: false,
                    plan_type: 'PENDING_APPROVAL',
                    expire_at: new Date(0).toISOString()
                }, { onConflict: 'user_id' });

            pushAdminNotification(
                'มีสมาชิกใหม่ผ่าน Telegram Mini App (รออนุมัติ)',
                `Username: ${chosenUsername}${tgUser.username ? ` (@${tgUser.username})` : ''} • รอแอดมินอนุมัติสิทธิ์`
            );
        }

        const fp = getClientFingerprint(req);
        const chosenUname = (targetUser.email || '').split('@')[0];
        const isTargetAdmin = ADMIN_EMAILS.includes((targetUser.email || '').toLowerCase());
        await upsertUserFingerprint(targetUser.id, {
            username: chosenUname,
            ip_address: fp.ip,
            device_id: fp.deviceId,
            browser_id: fp.browserId,
            tg_id: tgId
        });

        const ipBan = !isTargetAdmin ? isIpBlocked(fp.ip) : null;
        if (ipBan) {
            return res.status(403).json({
                success: false,
                error: `เครือข่าย (IP: ${fp.ip}) ถูกจำกัดสิทธิ์การใช้งาน กรุณาติดต่อผู้ดูแล @huimin168`
            });
        }

        // สร้าง Magic Link Token เพื่อให้ฝั่งหน้าเว็บล็อกอินเข้า Supabase Session ได้ทันที
        const { data: linkData, error: linkErr } = await supabase.auth.admin.generateLink({
            type: 'magiclink',
            email: targetUser.email
        });

        if (linkErr || !linkData || !linkData.properties || !linkData.properties.hashed_token) {
            throw new Error(linkErr ? linkErr.message : 'ไม่สามารถสร้าง Token เข้าสู่ระบบได้');
        }

        return res.json({
            success: true,
            token_hash: linkData.properties.hashed_token,
            username: (targetUser.email || '').split('@')[0],
            isNewUser
        });
    } catch (err) {
        console.error('Telegram Mini App Auth Error:', err);
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/license/status', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    const uname = (req.user.email || '').split('@')[0];
    const fp = getClientFingerprint(req);
    const tgMetaId = req.user.user_metadata && req.user.user_metadata.tg_id ? String(req.user.user_metadata.tg_id) : null;

    await upsertUserFingerprint(userId, {
        username: uname,
        ip_address: fp.ip,
        device_id: fp.deviceId,
        browser_id: fp.browserId,
        tg_id: tgMetaId
    });

    const ipBan = !req.isAdmin ? isIpBlocked(fp.ip) : null;

    try {
        const { data, error } = await supabase
            .from('licenses')
            .select('*')
            .eq('user_id', userId)
            .maybeSingle();

        if (error) throw error;

        const isPendingOrNone = !data || data.is_active !== true || data.plan_type === 'PENDING_APPROVAL';
        const expireDate = data && data.expire_at ? new Date(data.expire_at) : null;
        const isExpired = !expireDate || isNaN(expireDate.getTime()) || new Date() > expireDate;

        if (ipBan) {
            return res.json({
                valid: false,
                isAdmin: req.isAdmin,
                ipBlocked: true,
                autoTrialEnabled: AUTO_TRIAL_ENABLED,
                trialEligible: false,
                trialBlockedReason: `เครือข่าย (IP: ${fp.ip}) ถูกจำกัดสิทธิ์การใช้งาน (${ipBan.reason || 'ป้องกันทดลองซ้ำ'})`,
                message: 'IP ของคุณถูกจำกัดสิทธิ์ (ติดต่อ @huimin168)'
            });
        }

        if (isPendingOrNone || isExpired) {
            const trialCheck = await checkTrialEligibility({
                user_id: userId,
                ip_address: fp.ip,
                device_id: fp.deviceId,
                browser_id: fp.browserId,
                tg_id: tgMetaId
            });

            const alreadyHadPaidOrRevoked = Boolean(
                data &&
                data.plan_type &&
                data.plan_type !== 'PENDING_APPROVAL'
            );

            const canClaimTrial = AUTO_TRIAL_ENABLED && !alreadyHadPaidOrRevoked && trialCheck.eligible;
            let blockedReason = '';
            if (!trialCheck.eligible) {
                blockedReason = `เครื่องหรือเครือข่ายนี้เคยใช้สิทธิ์ทดลองฟรีไปแล้ว (${trialCheck.matchedBy.join(', ')}) ไม่สามารถทดลองซ้ำได้`;
            } else if (alreadyHadPaidOrRevoked) {
                blockedReason = data.plan_type === 'TRIAL_24H' || data.plan_type === 'TRIAL_BLOCKED'
                    ? 'บัญชีนี้เคยใช้สิทธิ์ทดลองฟรีไปแล้ว กรุณาเลือกแพ็กเกจ VIP เพื่อใช้งานต่อ'
                    : 'สิทธิ์ VIP เดิมหมดอายุแล้ว กรุณาต่ออายุแพ็กเกจกับผู้ดูแล @huimin168';
            }

            return res.json({
                valid: false,
                isAdmin: req.isAdmin,
                ipBlocked: false,
                autoTrialEnabled: AUTO_TRIAL_ENABLED,
                trialEligible: canClaimTrial,
                trialBlockedReason: blockedReason,
                plan: data ? data.plan_type : 'PENDING_APPROVAL',
                message: blockedReason || 'รออนุมัติสิทธิ์ (หรือกดรับสิทธิ์ทดลองฟรี 1 วัน)'
            });
        }

        return res.json({
            valid: true,
            isAdmin: req.isAdmin,
            ipBlocked: false,
            autoTrialEnabled: AUTO_TRIAL_ENABLED,
            trialEligible: false,
            expireDate: data.expire_at,
            plan: data.plan_type || 'VIP'
        });
    } catch (err) {
        return res.status(500).json({ valid: false, isAdmin: req.isAdmin, message: err.message });
    }
});

// ================= SELF-SERVICE 1-DAY TRIAL (STRICT IP / DEVICE / TG LOCK) =================

app.post('/api/trial/claim', authenticateUser, async (req, res) => {
    if (!AUTO_TRIAL_ENABLED) {
        return res.status(403).json({
            success: false,
            error: 'ขณะนี้ระบบรับสิทธิ์ทดลองอัตโนมัติปิดอยู่ กรุณาทักผู้ดูแล @huimin168 เพื่อขออนุมัติสิทธิ์ครับ'
        });
    }

    const userId = req.user.id;
    const uname = (req.user.email || '').split('@')[0];
    const fp = getClientFingerprint(req);
    const tgMetaId = req.user.user_metadata && req.user.user_metadata.tg_id ? String(req.user.user_metadata.tg_id) : null;

    await upsertUserFingerprint(userId, {
        username: uname,
        ip_address: fp.ip,
        device_id: fp.deviceId,
        browser_id: fp.browserId,
        tg_id: tgMetaId
    });

    if (!req.isAdmin) {
        const ipBan = isIpBlocked(fp.ip);
        if (ipBan) {
            return res.status(403).json({
                success: false,
                error: `เครือข่าย IP (${fp.ip}) ถูกจำกัดสิทธิ์การใช้งาน ไม่สามารถรับสิทธิ์ทดลองฟรีได้ กรุณาติดต่อ @huimin168`
            });
        }
    }

    try {
        const { data: existingLic } = await supabase
            .from('licenses')
            .select('*')
            .eq('user_id', userId)
            .maybeSingle();

        if (existingLic && existingLic.plan_type && existingLic.plan_type !== 'PENDING_APPROVAL') {
            return res.status(403).json({
                success: false,
                error: 'บัญชีนี้เคยได้รับสิทธิ์ใช้งานไปแล้ว ไม่สามารถกดรับสิทธิ์ทดลองฟรีซ้ำได้ครับ'
            });
        }

        const { data: acc } = await supabase
            .from('accounts')
            .select('phone')
            .eq('user_id', userId)
            .maybeSingle();

        const trialCheck = await checkTrialEligibility({
            user_id: userId,
            ip_address: fp.ip,
            device_id: fp.deviceId,
            browser_id: fp.browserId,
            tg_id: tgMetaId,
            tg_phone: acc ? acc.phone : null
        });

        if (!trialCheck.eligible) {
            pushAdminNotification(
                '🚨 สกัดการขอทดลองฟรีซ้ำ',
                `ผู้ใช้ "${uname}" พยายามรับทดลองฟรีซ้ำ • ตรวจพบ: ${trialCheck.matchedBy.join(', ')} (เคยใช้โดย: ${trialCheck.previousUser})`
            );
            return res.status(403).json({
                success: false,
                duplicateTrial: true,
                error: `ไม่สามารถรับสิทธิ์ทดลองฟรีซ้ำได้ — ตรวจพบว่าเครื่องหรือเครือข่ายนี้เคยใช้สิทธิ์ไปแล้ว (${trialCheck.matchedBy.join(', ')}) กรุณาสมัครแพ็กเกจ VIP กับ @huimin168 ครับ`
            });
        }

        const newExpire = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const { error: upsertErr } = await supabase
            .from('licenses')
            .upsert({
                user_id: userId,
                is_active: true,
                plan_type: 'TRIAL_24H',
                expire_at: newExpire.toISOString()
            }, { onConflict: 'user_id' });

        if (upsertErr) throw upsertErr;

        await recordTrialClaim({
            user_id: userId,
            username: uname,
            ip_address: fp.ip,
            device_id: fp.deviceId,
            browser_id: fp.browserId,
            tg_id: tgMetaId,
            tg_phone: acc ? acc.phone : null
        });

        pushAdminNotification(
            '🎁 สมาชิกเปิดทดลองฟรี 1 วันอัตโนมัติ',
            `Username: ${uname} | IP: ${fp.ip} • ล็อก IP และรหัสเครื่องเรียบร้อย`
        );

        return res.json({
            success: true,
            expireDate: newExpire.toISOString(),
            message: '🎉 เปิดสิทธิ์ทดลองใช้งานฟรี 1 วัน (24 ชม.) เรียบร้อยแล้ว! ระบบบันทึกสิทธิ์ตามเครื่องและ IP ของคุณ (1 สิทธิ์/เครื่อง)'
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/loop/config', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    const loopHours = Math.max(0, parseInt(req.body.loopHours, 10) || 0);
    userLoopConfigs.set(userId, loopHours);
    hydratedUserConfigs.add(userId);

    const queue = userQueues.get(userId);
    if (queue) {
        queue.loopHours = loopHours;
    }

    persistQueueState(userId, { loop_hours: loopHours, username: (req.user.email || '').split('@')[0] });

    return res.json({
        success: true,
        loopHours,
        message: loopHours > 0
            ? `ตั้งค่าวนยิงซ้ำอัตโนมัติทุก ~${loopHours} ชั่วโมง (สุ่มเวลาแบบเนียน) เรียบร้อย`
            : 'ปิดโหมดวนลูปแล้ว (ยิงรอบเดียว)'
    });
});

app.post('/api/rotation/config', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    const rotateCount = [1, 3, 5].includes(parseInt(req.body.rotateCount, 10))
        ? parseInt(req.body.rotateCount, 10)
        : 1;
    userRotationConfigs.set(userId, rotateCount);
    hydratedUserConfigs.add(userId);

    const queue = userQueues.get(userId);
    if (queue) {
        queue.rotateCount = rotateCount;
    }

    persistQueueState(userId, { rotate_count: rotateCount, username: (req.user.email || '').split('@')[0] });

    return res.json({
        success: true,
        rotateCount,
        message: rotateCount > 1
            ? `เปิดโหมดสุ่มสลับ ${rotateCount} โพสต์ล่าสุดจาก Saved Messages เรียบร้อย`
            : 'ใช้โหมดยิงเฉพาะโพสต์ล่าสุด 1 โพสต์'
    });
});

app.post('/api/stealth/config', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    const current = getUserStealthConfig(userId);
    const updated = sanitizeStealthConfig(req.body || {}, current);
    userStealthConfigs.set(userId, updated);
    hydratedUserConfigs.add(userId);

    const queue = userQueues.get(userId);
    if (queue) {
        queue.stealth = updated;
    }

    persistQueueState(userId, { stealth_config: updated, username: (req.user.email || '').split('@')[0] });

    const profile = HUMAN_PROFILES[updated.humanMode] || HUMAN_PROFILES.stealth;
    return res.json({
        success: true,
        stealth: updated,
        message: `อัปเดตโหมดความเนียนเป็น "${profile.label}" เรียบร้อย`
    });
});

// ================= ADMIN PANEL API =================

app.get('/api/admin/notifications', authenticateUser, requireAdmin, (req, res) => {
    return res.json({ success: true, notifications: adminNotifications });
});

async function buildAdminDashboardData() {
    const { data: usersData, error: usersErr } = await supabase.auth.admin.listUsers({ perPage: 1000 });
    if (usersErr) throw usersErr;

    const { data: licenses } = await supabase.from('licenses').select('*');
    const { data: accounts } = await supabase.from('accounts').select('user_id, phone, first_name');

    if (trialTablesReady) {
        const [fpRes, claimRes, banRes] = await Promise.all([
            supabase.from('user_fingerprints').select('*').limit(5000),
            supabase.from('trial_claims').select('*').limit(5000),
            supabase.from('blocked_ips').select('*').limit(5000)
        ]);
        if (!fpRes.error && Array.isArray(fpRes.data)) {
            memFingerprints.clear();
            for (const r of fpRes.data) if (r && r.user_id) memFingerprints.set(r.user_id, r);
        }
        if (!claimRes.error && Array.isArray(claimRes.data)) {
            memTrialClaims.length = 0;
            for (const r of claimRes.data) memTrialClaims.push(r);
        }
        if (!banRes.error && Array.isArray(banRes.data)) {
            blockedIpsMap.clear();
            for (const r of banRes.data) if (r && r.ip_address) blockedIpsMap.set(r.ip_address, r);
        }
    }

    const licenseMap = new Map((licenses || []).map(l => [l.user_id, l]));
    const accountMap = new Map((accounts || []).map(a => [a.user_id, a]));
    const ipCounts = new Map();
    for (const fpRow of memFingerprints.values()) {
        if (fpRow.ip_address && fpRow.ip_address !== 'unknown') {
            ipCounts.set(fpRow.ip_address, (ipCounts.get(fpRow.ip_address) || 0) + 1);
        }
    }
    const nowMs = Date.now();
    const threeDaysMs = 3 * 24 * 60 * 60 * 1000;

    let activeVip = 0;
    let pendingApproval = 0;
    let expiringSoon = 0;
    let expiredOrRevoked = 0;
    let linkedTelegram = 0;

    const userById = new Map();
    const combined = (usersData.users || [])
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
        .map(u => {
            const lic = licenseMap.get(u.id);
            const acc = accountMap.get(u.id);
            const q = userQueues.get(u.id);
            const isQueueRunning = Boolean(q && q.isRunning);
            const username = (u.email || '').split('@')[0];
            userById.set(u.id, username);

            const expDate = lic && lic.expire_at ? new Date(lic.expire_at) : null;
            const expMs = expDate && !isNaN(expDate.getTime()) ? expDate.getTime() : 0;
            const isActiveVip = Boolean(lic && lic.is_active === true && lic.plan_type !== 'PENDING_APPROVAL' && expMs > nowMs);
            const isPending = Boolean(!lic || lic.plan_type === 'PENDING_APPROVAL');
            const isExpiring = isActiveVip && (expMs - nowMs) <= threeDaysMs;

            if (isActiveVip) {
                activeVip++;
                if (isExpiring) expiringSoon++;
            } else if (isPending) {
                pendingApproval++;
            } else {
                expiredOrRevoked++;
            }

            if (acc && acc.phone) linkedTelegram++;

            const fpRow = memFingerprints.get(u.id) || {};
            const userIp = fpRow.ip_address || null;
            const userTgId = fpRow.tg_id || (u.user_metadata && u.user_metadata.tg_id ? String(u.user_metadata.tg_id) : null);
            const dupCheck = matchTrialAbuseFromList(memTrialClaims, {
                ip_address: userIp,
                device_id: fpRow.device_id,
                browser_id: fpRow.browser_id,
                tg_id: userTgId,
                tg_phone: (acc && acc.phone) || fpRow.tg_phone || null
            }, u.id);

            return {
                id: u.id,
                username,
                email: u.email,
                created_at: u.created_at,
                is_active: lic ? Boolean(lic.is_active) : false,
                plan_type: lic ? lic.plan_type : null,
                expire_at: lic ? lic.expire_at : null,
                is_valid_vip: isActiveVip,
                is_pending: isPending,
                is_expiring_soon: isExpiring,
                tg_phone: acc ? acc.phone : null,
                tg_name: acc ? acc.first_name : null,
                auth_provider: (u.user_metadata && u.user_metadata.auth_provider) || 'password',
                tg_username: (u.user_metadata && u.user_metadata.tg_username) || null,
                last_ip: userIp,
                ip_shared_count: userIp ? (ipCounts.get(userIp) || 1) : 0,
                is_ip_banned: Boolean(userIp && blockedIpsMap.has(userIp)),
                has_trial_duplicate: !dupCheck.eligible,
                trial_duplicate_note: !dupCheck.eligible ? `${dupCheck.matchedBy.join(', ')} (เดิม: ${dupCheck.previousUser})` : null,
                is_queue_running: isQueueRunning,
                queue_sent: isQueueRunning ? (q.sent || 0) : 0,
                queue_failed: isQueueRunning ? (q.failed || 0) : 0,
                queue_total: isQueueRunning ? (q.total || 0) : 0,
                queue_remaining: isQueueRunning && Array.isArray(q.targets) ? q.targets.length : 0,
                queue_current_group: isQueueRunning ? (q.currentGroup || '-') : null
            };
        });

    const liveQueues = [];
    let waitingLoopCount = 0;
    for (const [uid, q] of userQueues.entries()) {
        if (!q || !q.isRunning) continue;
        if (q.isWaitingNextLoop) waitingLoopCount++;
        const stealth = q.stealth || getUserStealthConfig(uid);
        liveQueues.push({
            userId: uid,
            username: q.username || userById.get(uid) || 'member',
            sent: q.sent || 0,
            failed: q.failed || 0,
            remaining: Array.isArray(q.targets) ? q.targets.length : 0,
            total: q.total || 0,
            currentGroup: q.currentGroup || '-',
            nextDelay: q.nextDelay || 0,
            loopHours: q.loopHours || 0,
            rotateCount: q.rotateCount || 1,
            humanMode: stealth.humanMode || 'stealth',
            cycleCount: q.cycleCount || 1,
            isWaitingNextLoop: Boolean(q.isWaitingNextLoop),
            isOnBreak: Boolean(q.isOnBreak),
            autoResumed: Boolean(q.autoResumed)
        });
    }

    liveQueues.sort((a, b) => Number(a.isWaitingNextLoop) - Number(b.isWaitingNextLoop));

    return {
        summary: {
            totalUsers: combined.length,
            activeVip,
            pendingApproval,
            expiringSoon,
            expiredOrRevoked,
            linkedTelegram,
            runningQueuesCount: liveQueues.length,
            sendingNowCount: liveQueues.length - waitingLoopCount,
            waitingLoopCount,
            persistentReady: persistentQueueTableReady,
            uptimeSeconds: Math.floor(process.uptime())
        },
        liveQueues,
        users: combined,
        notifications: adminNotifications.slice(0, 30)
    };
}

app.get('/api/admin/overview', authenticateUser, requireAdmin, async (req, res) => {
    try {
        const data = await buildAdminDashboardData();
        return res.json({ success: true, ...data });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/admin/users', authenticateUser, requireAdmin, async (req, res) => {
    try {
        const data = await buildAdminDashboardData();
        return res.json({ success: true, users: data.users, summary: data.summary });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/stop-queue', authenticateUser, requireAdmin, async (req, res) => {
    const { targetUserId, username } = req.body || {};
    if (!targetUserId) {
        return res.status(400).json({ success: false, error: 'ไม่พบรหัสผู้ใช้ที่ต้องการหยุดคิว' });
    }
    try {
        const queue = userQueues.get(targetUserId);
        if (queue) {
            queue.isRunning = false;
            queue.isWaitingNextLoop = false;
            queue.nextRunAt = null;
            queue.nextDelay = 0;
            queue.currentGroup = '- ถูกสั่งหยุดคิวโดยผู้ดูแลระบบ -';
        }
        await markQueueStoppedInDB(targetUserId);
        pushAdminNotification('แอดมินสั่งหยุดคิวสด', `สั่งหยุดคิวของผู้ใช้ "${username || targetUserId}" เรียบร้อยแล้ว`);
        return res.json({
            success: true,
            message: `สั่งหยุดคิวของผู้ใช้ "${username || targetUserId}" เรียบร้อยแล้ว`
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/grant-license', authenticateUser, requireAdmin, async (req, res) => {
    const { targetUserId, days, planType, forceOverride } = req.body || {};
    const numDays = parseInt(days, 10);

    if (!targetUserId || isNaN(numDays) || numDays <= 0) {
        return res.status(400).json({ success: false, error: 'ข้อมูลผู้ใช้หรือจำนวนวันไม่ถูกต้อง' });
    }

    try {
        const resolvedPlan = (planType && planType !== 'PENDING_APPROVAL') ? planType : `VIP_${numDays}D`;
        const isTrialGrant = resolvedPlan === 'TRIAL_24H';
        const fpRow = memFingerprints.get(targetUserId) || {};
        const { data: accRow } = await supabase
            .from('accounts')
            .select('phone')
            .eq('user_id', targetUserId)
            .maybeSingle();

        // ป้องกันการกดอนุมัติทดลองฟรี 1 วันซ้ำบน IP / เครื่อง / เบอร์ Telegram เดิม
        if (isTrialGrant && !forceOverride) {
            const trialCheck = await checkTrialEligibility({
                user_id: targetUserId,
                ip_address: fpRow.ip_address || null,
                device_id: fpRow.device_id || null,
                browser_id: fpRow.browser_id || null,
                tg_id: fpRow.tg_id || null,
                tg_phone: (accRow && accRow.phone) || fpRow.tg_phone || null
            });

            if (!trialCheck.eligible) {
                return res.status(409).json({
                    success: false,
                    duplicateTrial: true,
                    error: `ตรวจพบประวัติทดลองฟรีซ้ำ (${trialCheck.matchedBy.join(', ')}) เคยใช้โดยบัญชี "${trialCheck.previousUser}"`
                });
            }
        }

        const { data: existing, error: fetchErr } = await supabase
            .from('licenses')
            .select('*')
            .eq('user_id', targetUserId)
            .maybeSingle();

        if (fetchErr) throw fetchErr;

        let baseDate = new Date();
        if (existing && existing.is_active === true && existing.plan_type !== 'PENDING_APPROVAL' && existing.expire_at) {
            const oldExp = new Date(existing.expire_at);
            if (!isNaN(oldExp.getTime()) && oldExp.getTime() > baseDate.getTime()) {
                baseDate = oldExp;
            }
        }

        const newExpire = new Date(baseDate.getTime() + numDays * 24 * 60 * 60 * 1000);

        const { error: upsertErr } = await supabase
            .from('licenses')
            .upsert({
                user_id: targetUserId,
                is_active: true,
                plan_type: resolvedPlan,
                expire_at: newExpire.toISOString()
            }, { onConflict: 'user_id' });

        if (upsertErr) throw upsertErr;

        if (isTrialGrant) {
            await recordTrialClaim({
                user_id: targetUserId,
                username: fpRow.username || null,
                ip_address: fpRow.ip_address || null,
                device_id: fpRow.device_id || null,
                browser_id: fpRow.browser_id || null,
                tg_id: fpRow.tg_id || null,
                tg_phone: (accRow && accRow.phone) || fpRow.tg_phone || null
            });
        }

        return res.json({
            success: true,
            message: `อนุมัติเพิ่ม ${numDays} วันเรียบร้อย (หมดอายุ: ${newExpire.toLocaleDateString('th-TH')} ${newExpire.toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })})`
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/block-ip', authenticateUser, requireAdmin, async (req, res) => {
    const { ipAddress, targetUserId, username, reason } = req.body || {};
    const targetIp = ipAddress || (targetUserId && memFingerprints.get(targetUserId)?.ip_address) || '';
    if (!targetIp || targetIp === 'unknown') {
        return res.status(400).json({ success: false, error: 'ไม่พบ IP Address ของสมาชิกนี้ (ผู้ใช้อาจยังไม่เคยล็อกอินหลังอัปเดต)' });
    }

    try {
        await blockIpAddress(
            targetIp,
            reason || `จำกัด IP จากบัญชี ${username || targetUserId || targetIp}`,
            (req.user.email || '').split('@')[0]
        );

        // หยุดคิวที่กำลังรันอยู่ของบัญชีที่ผูกกับ IP นี้
        if (targetUserId) {
            const q = userQueues.get(targetUserId);
            if (q) {
                q.isRunning = false;
                q.loopHours = 0;
                userQueues.delete(targetUserId);
            }
            await markQueueStoppedInDB(targetUserId, { loop_hours: 0 });
        }

        pushAdminNotification('🚫 จำกัด IP เครื่องเรียบร้อย', `IP: ${targetIp} (อ้างอิงผู้ใช้: ${username || '-'})`);
        return res.json({
            success: true,
            message: `🚫 จำกัด IP ${targetIp} เรียบร้อยแล้ว (เครื่องนี้จะไม่สามารถสมัครรับทดลองฟรีหรือสั่งรันคิวได้)`
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/unblock-ip', authenticateUser, requireAdmin, async (req, res) => {
    const { ipAddress } = req.body || {};
    if (!ipAddress) {
        return res.status(400).json({ success: false, error: 'ไม่พบ IP Address ที่ต้องการปลดแบน' });
    }
    try {
        await unblockIpAddress(ipAddress);
        pushAdminNotification('✅ ปลดแบน IP เรียบร้อย', `IP: ${ipAddress}`);
        return res.json({ success: true, message: `✅ ปลดล็อก IP ${ipAddress} เรียบร้อยแล้ว` });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/revoke-license', authenticateUser, requireAdmin, async (req, res) => {
    const { targetUserId } = req.body;
    if (!targetUserId) {
        return res.status(400).json({ success: false, error: 'ไม่พบรหัสผู้ใช้' });
    }

    try {
        const queue = userQueues.get(targetUserId);
        if (queue) {
            queue.isRunning = false;
            queue.loopHours = 0;
            userQueues.delete(targetUserId);
        }
        await markQueueStoppedInDB(targetUserId, { loop_hours: 0 });

        const { error } = await supabase
            .from('licenses')
            .upsert({
                user_id: targetUserId,
                is_active: false,
                plan_type: 'REVOKED',
                expire_at: new Date().toISOString()
            }, { onConflict: 'user_id' });

        if (error) throw error;

        return res.json({ success: true, message: 'ระงับสิทธิ์การใช้งานเรียบร้อยแล้ว' });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/reset-password', authenticateUser, requireAdmin, async (req, res) => {
    const { targetUserId, newPassword } = req.body;
    if (!targetUserId || !newPassword || newPassword.trim().length < 6) {
        return res.status(400).json({ success: false, error: 'รหัสผ่านใหม่ต้องมีอย่างน้อย 6 ตัวอักษร' });
    }

    try {
        const { error } = await supabase.auth.admin.updateUserById(targetUserId, {
            password: newPassword.trim()
        });

        if (error) throw error;

        return res.json({ success: true, message: 'เปลี่ยนรหัสผ่านให้สมาชิกเรียบร้อยแล้ว' });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/admin/delete-user', authenticateUser, requireAdmin, async (req, res) => {
    const { targetUserId, username } = req.body;
    if (!targetUserId) {
        return res.status(400).json({ success: false, error: 'ไม่พบรหัสผู้ใช้ที่ต้องการลบ' });
    }
    if (targetUserId === req.user.id) {
        return res.status(400).json({ success: false, error: 'ไม่สามารถลบบัญชีแอดมินที่กำลังล็อกอินอยู่ได้' });
    }

    try {
        const q = userQueues.get(targetUserId);
        if (q) {
            q.isRunning = false;
            q.loopHours = 0;
        }
        userQueues.delete(targetUserId);
        userLoopConfigs.delete(targetUserId);
        userRotationConfigs.delete(targetUserId);
        userStealthConfigs.delete(targetUserId);
        userFailedGroups.delete(targetUserId);
        hydratedUserConfigs.delete(targetUserId);
        loginClients.delete(targetUserId);
        await deleteQueueStateFromDB(targetUserId);

        await supabase.from('execution_logs').delete().eq('user_id', targetUserId);
        await supabase.from('groups').delete().eq('user_id', targetUserId);
        if (profilesTableReady) {
            await supabase.from('telegram_account_profiles').delete().eq('user_id', targetUserId);
        }
        for (const k of Array.from(memAccountProfiles.keys())) {
            if (k.startsWith(`${targetUserId}::`)) memAccountProfiles.delete(k);
        }
        await supabase.from('accounts').delete().eq('user_id', targetUserId);
        await supabase.from('licenses').delete().eq('user_id', targetUserId);

        const { error: delAuthErr } = await supabase.auth.admin.deleteUser(targetUserId);
        if (delAuthErr) throw delAuthErr;

        pushAdminNotification('ลบสมาชิกออกจากระบบ', `แอดมินลบผู้ใช้ "${username || targetUserId}" เรียบร้อยแล้ว`);
        return res.json({ success: true, message: `ลบผู้ใช้ "${username || targetUserId}" เรียบร้อยแล้ว` });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// ================= TELEGRAM & QUEUE API =================

function normalizePhoneNumber(rawPhone) {
    let cleaned = String(rawPhone || '').replace(/[\s\-()]/g, '').trim();
    if (!cleaned) return '';
    // รองรับเบอร์ไทยที่กรอก 08xxxxxxxx -> +668xxxxxxxx
    if (/^0\d{9}$/.test(cleaned)) {
        cleaned = '+66' + cleaned.slice(1);
    } else if (!cleaned.startsWith('+') && /^\d{8,15}$/.test(cleaned)) {
        cleaned = '+' + cleaned;
    }
    return cleaned;
}

app.post('/api/telegram/send-code', authenticateUser, async (req, res) => {
    const phone = normalizePhoneNumber(req.body && req.body.phone);
    const userId = req.user.id;

    if (!phone) {
        return res.status(400).json({ success: false, error: 'กรุณากรอกเบอร์โทรศัพท์ให้ถูกต้อง เช่น +66812345678' });
    }

    try {
        // ปิดการเชื่อมต่อเดิมที่ค้างอยู่ก่อนสร้างรอบใหม่
        const oldPending = loginClients.get(userId);
        if (oldPending && oldPending.client) {
            await oldPending.client.disconnect().catch(() => {});
            loginClients.delete(userId);
        }

        const client = new TelegramClient(
            new StringSession(''),
            TELEGRAM_API_ID,
            TELEGRAM_API_HASH,
            { connectionRetries: 5 }
        );

        await client.connect();

        const { phoneCodeHash, isCodeViaApp } = await client.sendCode(
            { apiId: TELEGRAM_API_ID, apiHash: TELEGRAM_API_HASH },
            phone
        );

        loginClients.set(userId, { client, phone, phoneCodeHash });

        return res.json({
            success: true,
            phone,
            message: 'ส่งรหัส OTP เรียบร้อยแล้ว (ตรวจดูในแอป Telegram)',
            isCodeViaApp
        });
    } catch (err) {
        console.error('Send Code Error:', err);
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/telegram/verify-code', authenticateUser, async (req, res) => {
    const { code, password } = req.body;
    const userId = req.user.id;
    const pending = loginClients.get(userId);

    if (!pending) {
        return res.status(400).json({ success: false, error: 'เซสชันหมดอายุ กรุณากดขอรหัสใหม่' });
    }

    const { client, phone, phoneCodeHash } = pending;

    try {
        try {
            await client.invoke(
                new Api.auth.SignIn({
                    phoneNumber: phone,
                    phoneCodeHash: phoneCodeHash,
                    phoneCode: code.trim(),
                })
            );
        } catch (signInErr) {
            if (signInErr.errorMessage === 'SESSION_PASSWORD_NEEDED') {
                if (!password) {
                    return res.status(400).json({
                        success: false,
                        needsPassword: true,
                        error: 'บัญชีนี้เปิดใช้งาน 2FA กรุณากรอกรหัสผ่าน 2-Step'
                    });
                }
                await client.signInWithPassword(
                    { apiId: TELEGRAM_API_ID, apiHash: TELEGRAM_API_HASH },
                    {
                        password: async () => password.trim(),
                        onError: (err) => { throw err; }
                    }
                );
            } else {
                throw signInErr;
            }
        }

        const sessionString = client.session.save();
        const me = await client.getMe();
        const firstName = me.firstName || me.username || 'Telegram User';
        const linkedTgId = me && me.id ? String(me.id) : null;
        const fp = getClientFingerprint(req);
        const uname = (req.user.email || '').split('@')[0];

        await upsertUserFingerprint(userId, {
            username: uname,
            ip_address: fp.ip,
            device_id: fp.deviceId,
            browser_id: fp.browserId,
            tg_id: linkedTgId,
            tg_phone: phone
        });

        // ตรวจสอบกรณีบัญชีนี้อยู่ในโหมดทดลองฟรี 1 วัน ห้ามนำเบอร์/บัญชี Telegram ที่เคยทดลองฟรีแล้วมาวนใช้ซ้ำ
        if (!req.isAdmin) {
            const { data: userLic } = await supabase
                .from('licenses')
                .select('plan_type, is_active')
                .eq('user_id', userId)
                .maybeSingle();

            if (userLic && userLic.plan_type === 'TRIAL_24H') {
                const phoneDup = await checkTrialEligibility({
                    tg_phone: phone,
                    tg_id: linkedTgId
                }, userId);

                if (!phoneDup.eligible) {
                    loginClients.delete(userId);
                    await client.disconnect().catch(() => {});
                    await supabase
                        .from('licenses')
                        .upsert({
                            user_id: userId,
                            is_active: false,
                            plan_type: 'TRIAL_BLOCKED',
                            expire_at: new Date().toISOString()
                        }, { onConflict: 'user_id' });

                    await recordTrialClaim({
                        user_id: userId,
                        username: uname,
                        ip_address: fp.ip,
                        device_id: fp.deviceId,
                        browser_id: fp.browserId,
                        tg_id: linkedTgId,
                        tg_phone: phone
                    });

                    pushAdminNotification(
                        '🚨 สกัดการวนเบอร์ Telegram ทดลองฟรีซ้ำ',
                        `ผู้ใช้ "${uname}" พยายามผูกเบอร์ ${phone} ที่เคยใช้ทดลองฟรีแล้ว (เดิม: ${phoneDup.previousUser}) ระบบระงับสิทธิ์ทดลองอัตโนมัติ`
                    );

                    return res.status(403).json({
                        success: false,
                        error: `บัญชีหรือเบอร์ Telegram (${phone}) นี้เคยใช้สิทธิ์ทดลองฟรีกับบัญชีอื่นไปแล้ว ระบบได้ระงับสิทธิ์ทดลองซ้ำอัตโนมัติ กรุณาสมัครแพ็กเกจ VIP กับ @huimin168 ครับ`
                    });
                }

                // ผูกเบอร์ & Telegram ID เข้าบันทึกสิทธิ์ทดลอง เพื่อป้องกันนำเบอร์นี้ไปวนใช้บัญชีอื่นในอนาคต
                await recordTrialClaim({
                    user_id: userId,
                    username: uname,
                    ip_address: fp.ip,
                    device_id: fp.deviceId,
                    browser_id: fp.browserId,
                    tg_id: linkedTgId,
                    tg_phone: phone
                });
            }
        }

        // ตรวจสอบว่ากำลังเปลี่ยนเป็นบัญชี Telegram ใหม่หรือไม่ (แยกเก็บการติ๊กกลุ่มของเบอร์เดิมไว้ก่อนสลับ)
        const prevActiveAccount = await getActiveTelegramAccount(userId);
        const { data: existingAccounts } = await supabase
            .from('accounts')
            .select('phone')
            .eq('user_id', userId);

        const prevPhones = (existingAccounts || []).map(a => normalizePhoneNumber(a.phone)).filter(Boolean);
        const isSwitchingTelegram = prevPhones.some(p => p !== phone) || prevPhones.length > 1;

        if (isSwitchingTelegram) {
            // บันทึกการติ๊กกลุ่มและ Session ของเบอร์เดิมแยกเก็บไว้ใน telegram_account_profiles เผื่อสลับกลับมาใช้
            if (prevActiveAccount && normalizePhoneNumber(prevActiveAccount.phone) !== phone) {
                await snapshotActiveAccountGroups(userId, prevActiveAccount);
            }

            const oldQ = userQueues.get(userId);
            if (oldQ) {
                oldQ.isRunning = false;
                oldQ.loopHours = 0;
                userQueues.delete(userId);
            }
            const oldAj = userAutoJoinJobs.get(userId);
            if (oldAj) {
                oldAj.isRunning = false;
                userAutoJoinJobs.delete(userId);
            }
            userFailedGroups.delete(userId);
            await markQueueStoppedInDB(userId, { loop_hours: 0 });
            // ล้างรายการกลุ่มของบัญชีเดิมออกจากตาราง groups เพื่อไม่ให้ปนกับบัญชีที่ล็อกอินใหม่
            await supabase.from('groups').delete().eq('user_id', userId);
        }

        // บันทึกโปรไฟล์ของเบอร์ใหม่ (ยังคง selected_group_ids และ groups_snapshot เดิมของเบอร์นี้ไว้ถ้าเคยเชื่อมต่อมาก่อน)
        const savedProfile = await runWithUserProfileLock(userId, async () => {
            const prof = await upsertPhoneProfile(userId, phone, {
                first_name: firstName,
                session_string: sessionString
            });
            await replaceActiveAccountInDB(userId, {
                phone,
                session_string: sessionString,
                first_name: firstName
            });
            // ถ้าเพิ่งสลับเบอร์ หรือกำลังเชื่อมต่อใหม่ (กลุ่มในตารางว่าง) ให้กู้คืนกลุ่มและการติ๊กเดิมของเบอร์นี้ขึ้นมาก่อนทันที
            if (isSwitchingTelegram || prevPhones.length === 0) {
                await restoreGroupsFromPhoneProfile(userId, prof);
            } else {
                activeGroupsOwnerPhone.set(userId, phone);
            }
            return prof;
        });

        loginClients.delete(userId);
        await client.disconnect();

        const rememberedCount = savedProfile && Array.isArray(savedProfile.selected_group_ids)
            ? savedProfile.selected_group_ids.length
            : 0;
        const rememberNote = rememberedCount > 0 ? ` (กู้คืนการติ๊กกลุ่มเดิมของเบอร์นี้ไว้ ${rememberedCount} กลุ่ม)` : '';

        return res.json({
            success: true,
            switchedAccount: isSwitchingTelegram,
            rememberedSelectedCount: rememberedCount,
            message: isSwitchingTelegram
                ? `เปลี่ยนบัญชีเป็น ${firstName} (${phone}) เรียบร้อย! บันทึกการติ๊กกลุ่มของเบอร์เดิมแยกไว้แล้ว${rememberNote}`
                : `เชื่อมต่อบัญชี ${firstName} สำเร็จเรียบร้อย!${rememberNote}`,
            account: { phone, firstName }
        });
    } catch (err) {
        console.error('Verify Code Error:', err);
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/telegram/disconnect', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    try {
        const activeAcc = await getActiveTelegramAccount(userId);
        if (activeAcc && activeAcc.phone) {
            // บันทึกการติ๊กกลุ่มของเบอร์นี้เก็บไว้ก่อนตัดการเชื่อมต่อ แต่ล้าง session_string เพื่อความปลอดภัย
            await snapshotActiveAccountGroups(userId, activeAcc);
            await upsertPhoneProfile(userId, activeAcc.phone, { session_string: null });
        }

        const queue = userQueues.get(userId);
        if (queue) {
            queue.isRunning = false;
            queue.loopHours = 0;
            userQueues.delete(userId);
        }
        const aj = userAutoJoinJobs.get(userId);
        if (aj) {
            aj.isRunning = false;
            userAutoJoinJobs.delete(userId);
        }

        userFailedGroups.delete(userId);
        activeGroupsOwnerPhone.delete(userId);
        await markQueueStoppedInDB(userId, { loop_hours: 0 });
        await supabase.from('groups').delete().eq('user_id', userId);
        const { error } = await supabase.from('accounts').delete().eq('user_id', userId);

        if (error) throw error;

        return res.json({
            success: true,
            message: 'ตัดการเชื่อมต่อบัญชี Telegram เรียบร้อยแล้ว (ระบบจำการติ๊กกลุ่มของเบอร์นี้ไว้ให้เผื่อกลับมาเชื่อมต่อใหม่)'
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/telegram/accounts', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    try {
        const activeAcc = await getActiveTelegramAccount(userId);
        const activePhone = activeAcc ? normalizePhoneNumber(activeAcc.phone) : null;

        // ซิงก์โปรไฟล์ของบัญชีที่กำลังใช้งานอยู่ให้เป็นปัจจุบันเสมอ
        if (activeAcc && activePhone) {
            const existingProfile = await getPhoneProfile(userId, activePhone);
            if (!existingProfile || !existingProfile.session_string || !Array.isArray(existingProfile.groups_snapshot) || existingProfile.groups_snapshot.length === 0) {
                await snapshotActiveAccountGroups(userId, activeAcc);
            }
        }

        const profiles = await loadUserAccountProfiles(userId);

        // ดึงจำนวนกลุ่มปัจจุบันของบัญชีที่ใช้งานอยู่
        let activeTotalGroups = 0;
        let activeSelectedGroups = 0;
        if (activePhone) {
            const { data: liveGroups } = await supabase
                .from('groups')
                .select('is_selected')
                .eq('user_id', userId);
            activeTotalGroups = (liveGroups || []).length;
            activeSelectedGroups = (liveGroups || []).filter(g => g.is_selected === true).length;
        }

        const formatted = profiles.map(p => {
            const isCurrent = Boolean(activePhone && p.phone === activePhone);
            return {
                phone: p.phone,
                first_name: p.first_name || 'Telegram User',
                is_active_now: isCurrent,
                has_session: isCurrent ? true : Boolean(p.session_string),
                selected_count: isCurrent ? activeSelectedGroups : (Array.isArray(p.selected_group_ids) ? p.selected_group_ids.length : 0),
                total_groups: isCurrent ? activeTotalGroups : (Array.isArray(p.groups_snapshot) ? p.groups_snapshot.length : 0),
                updated_at: p.updated_at
            };
        });

        // เรียงให้บัญชีที่ล็อกอินใช้งานอยู่ขึ้นอันแรกเสมอ
        formatted.sort((a, b) => Number(b.is_active_now) - Number(a.is_active_now));

        return res.json({
            success: true,
            profilesTableReady,
            activePhone,
            accounts: formatted
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/telegram/switch-account', authenticateUser, requireActiveLicense, async (req, res) => {
    const userId = req.user.id;
    const targetPhone = normalizePhoneNumber(req.body && req.body.phone);
    if (!targetPhone) {
        return res.status(400).json({ success: false, error: 'กรุณาระบุเบอร์ Telegram ที่ต้องการสลับ' });
    }

    try {
        const currentAcc = await getActiveTelegramAccount(userId);
        const currentPhone = currentAcc ? normalizePhoneNumber(currentAcc.phone) : null;

        if (currentPhone && currentPhone === targetPhone) {
            return res.json({
                success: true,
                alreadyActive: true,
                message: `กำลังใช้งานบัญชี ${targetPhone} อยู่แล้วครับ`
            });
        }

        const targetProfile = await getPhoneProfile(userId, targetPhone);
        if (!targetProfile) {
            return res.status(404).json({ success: false, error: 'ไม่พบข้อมูลบัญชี Telegram เบอร์นี้' });
        }
        if (!targetProfile.session_string) {
            return res.status(400).json({
                success: false,
                needsOtp: true,
                phone: targetPhone,
                error: `เบอร์ ${targetPhone} ถูกตัดการเชื่อมต่อไปแล้ว กรุณายืนยันรหัส OTP ใหม่ (ระบบจะกู้คืนการติ๊กกลุ่มเดิม ${targetProfile.selected_group_ids.length} กลุ่มให้ทันที)`
            });
        }

        // 1) บันทึกการติ๊กกลุ่มของบัญชีเดิมไว้ก่อนสลับ (รอให้เสร็จสมบูรณ์ก่อนสลับจริง)
        if (currentAcc && currentPhone) {
            await snapshotActiveAccountGroups(userId, currentAcc);
        }

        // 2) หยุดคิวเดิมเพื่อไม่ให้ยิงสลับบัญชี
        const oldQ = userQueues.get(userId);
        if (oldQ) {
            oldQ.isRunning = false;
            oldQ.loopHours = 0;
            userQueues.delete(userId);
        }
        const oldAj = userAutoJoinJobs.get(userId);
        if (oldAj) {
            oldAj.isRunning = false;
            userAutoJoinJobs.delete(userId);
        }
        userFailedGroups.delete(userId);
        await markQueueStoppedInDB(userId, { loop_hours: 0 });

        // 3) สลับบัญชีในตาราง accounts + กู้คืนรายชื่อกลุ่มและการติ๊กเฉพาะของเบอร์เป้าหมายแบบ Atomic
        const restored = await runWithUserProfileLock(userId, async () => {
            await replaceActiveAccountInDB(userId, {
                phone: targetProfile.phone,
                session_string: targetProfile.session_string,
                first_name: targetProfile.first_name || 'Telegram User'
            });
            return await restoreGroupsFromPhoneProfile(userId, targetProfile);
        });

        return res.json({
            success: true,
            account: {
                phone: targetProfile.phone,
                first_name: targetProfile.first_name || 'Telegram User'
            },
            restoredGroupsCount: restored.total,
            restoredSelectedCount: restored.selected,
            needsSync: restored.total === 0,
            message: restored.total > 0
                ? `🔄 สลับเป็น ${targetProfile.first_name || targetProfile.phone} (${targetProfile.phone}) เรียบร้อย! กู้คืนกลุ่ม ${restored.total} กลุ่ม (ติ๊กเลือกไว้ ${restored.selected} กลุ่ม)`
                : `🔄 สลับเป็น ${targetProfile.first_name || targetProfile.phone} (${targetProfile.phone}) เรียบร้อย! กำลังดึงรายชื่อกลุ่มของเบอร์นี้...`
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/telegram/accounts/:phone', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    const targetPhone = normalizePhoneNumber(decodeURIComponent(req.params.phone || ''));
    if (!targetPhone) {
        return res.status(400).json({ success: false, error: 'เบอร์โทรศัพท์ไม่ถูกต้อง' });
    }

    try {
        const currentAcc = await getActiveTelegramAccount(userId);
        const isCurrent = Boolean(currentAcc && normalizePhoneNumber(currentAcc.phone) === targetPhone);

        if (isCurrent) {
            const q = userQueues.get(userId);
            if (q) {
                q.isRunning = false;
                q.loopHours = 0;
                userQueues.delete(userId);
            }
            userFailedGroups.delete(userId);
            await markQueueStoppedInDB(userId, { loop_hours: 0 });
            await supabase.from('groups').delete().eq('user_id', userId);
            await supabase.from('accounts').delete().eq('user_id', userId);
        }

        await deletePhoneProfile(userId, targetPhone);
        return res.json({
            success: true,
            message: `🗑️ ลบโปรไฟล์และการติ๊กกลุ่มที่บันทึกไว้ของเบอร์ ${targetPhone} เรียบร้อยแล้ว`
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/groups', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    try {
        const account = await getActiveTelegramAccount(userId);
        if (!account) {
            // ถ้ายังไม่ได้เชื่อมต่อบัญชี Telegram ให้ไม่แสดงกลุ่มค้างจากบัญชีเก่า
            await supabase.from('groups').delete().eq('user_id', userId);
            return res.json({
                success: true,
                activeAccount: null,
                folders: [],
                groups: []
            });
        }

        const [groupsRes, phoneProfile] = await Promise.all([
            supabase
                .from('groups')
                .select('*')
                .eq('user_id', userId)
                .order('group_name', { ascending: true }),
            getPhoneProfile(userId, account.phone).catch(() => null)
        ]);

        if (groupsRes.error) throw groupsRes.error;
        const { enrichedGroups, foldersList } = buildFoldersPayloadFromProfile(groupsRes.data || [], phoneProfile);

        return res.json({
            success: true,
            activeAccount: {
                phone: account.phone,
                first_name: account.first_name || 'Telegram User',
                updated_at: account.updated_at
            },
            folders: foldersList,
            groups: enrichedGroups
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/telegram/sync-groups', authenticateUser, requireActiveLicense, async (req, res) => {
    const userId = req.user.id;

    try {
        const account = await getActiveTelegramAccount(userId);

        if (!account) {
            return res.status(400).json({ success: false, error: 'กรุณาเชื่อมต่อบัญชี Telegram ก่อน' });
        }

        const client = new TelegramClient(
            new StringSession(account.session_string),
            TELEGRAM_API_ID,
            TELEGRAM_API_HASH,
            { connectionRetries: 5 }
        );

        await client.connect();
        const me = await client.getMe().catch(() => null);
        const dialogs = await client.getDialogs({});
        const groupMap = new Map();
        const groupMetaMap = new Map();
        const entityKeyToGroupId = new Map();
        const nowSec = Math.floor(Date.now() / 1000);

        for (const dialog of dialogs) {
            const entity = dialog.entity;
            if (!entity) continue;

            if (dialog.isUser || dialog.id.toString() === 'me' || dialog.title === 'Saved Messages') {
                continue;
            }

            const isGroup = dialog.isGroup;
            const isChannel = dialog.isChannel;
            const isBroadcastChannel = isChannel && entity.broadcast === true;

            if (isGroup && !isBroadcastChannel) {
                let canSend = true;
                if (entity.defaultBannedRights && entity.defaultBannedRights.sendMessages) {
                    canSend = false;
                }

                if (canSend) {
                    const rawId = dialog.id.toString();
                    if (!groupMap.has(rawId)) {
                        groupMap.set(rawId, {
                            user_id: userId,
                            group_id: rawId,
                            group_name: dialog.title || 'กลุ่มไม่มีชื่อ',
                            updated_at: new Date()
                        });

                        const rawDlg = dialog.dialog || {};
                        const muteUntil = rawDlg.notifySettings && rawDlg.notifySettings.muteUntil;
                        groupMetaMap.set(rawId, {
                            isArchived: Boolean(dialog.archived === true || dialog.folderId === 1 || rawDlg.folderId === 1),
                            isMuted: Boolean(muteUntil && Number(muteUntil) > nowSec),
                            isUnread: Boolean((dialog.unreadCount || 0) > 0 || rawDlg.unreadMark === true)
                        });

                        const entId = (entity.id !== undefined && entity.id !== null)
                            ? String(entity.id).replace(/^-100|^-/, '')
                            : '';
                        if (entId) {
                            if (isChannel || entity.className === 'Channel') {
                                entityKeyToGroupId.set(`channel:${entId}`, rawId);
                            } else {
                                entityKeyToGroupId.set(`chat:${entId}`, rawId);
                            }
                        }
                    }
                }
            }
        }

        // ดึงโฟลเดอร์แยกแชท (Chat Folders / Dialog Filters) ที่ตั้งไว้ในแอป Telegram ติดมาด้วย
        const { foldersByGroupId, folderSummaryList } = await fetchTelegramGroupFoldersMap(
            client,
            groupMetaMap,
            entityKeyToGroupId
        );

        await client.disconnect();

        // ดึงรายการกลุ่มเดิมในฐานข้อมูล + การติ๊กที่บันทึกแยกไว้สำหรับเบอร์นี้โดยเฉพาะ
        const [existingRes, savedPhoneSelectedSet] = await Promise.all([
            supabase
                .from('groups')
                .select('group_id, is_selected')
                .eq('user_id', userId),
            getSavedSelectedGroupSet(userId, account.phone)
        ]);

        if (existingRes.error) throw existingRes.error;
        const existingRows = existingRes.data || [];

        const existingSelectedMap = new Map();
        const staleGroupIds = [];
        for (const row of existingRows) {
            const gid = String(row.group_id);
            if (groupMap.has(gid)) {
                existingSelectedMap.set(gid, Boolean(row.is_selected));
            } else {
                staleGroupIds.push(gid);
            }
        }

        // ลบกลุ่มที่ไม่ได้อยู่ในบัญชี Telegram ที่ล็อกอินอยู่ (แก้ปัญหากลุ่ม 2 บัญชีมารวมกันอย่างเด็ดขาด)
        let removedCount = staleGroupIds.length;
        if (groupMap.size === 0) {
            await supabase.from('groups').delete().eq('user_id', userId);
        } else if (staleGroupIds.length > 0) {
            for (let i = 0; i < staleGroupIds.length; i += 200) {
                const chunk = staleGroupIds.slice(i, i + 200);
                await supabase
                    .from('groups')
                    .delete()
                    .eq('user_id', userId)
                    .in('group_id', chunk);
            }
            staleGroupIds.forEach(gid => clearFailedGroup(userId, gid));
        }

        // ตรวจสอบว่าตาราง groups ก่อนซิงก์เป็นของเบอร์นี้หรือไม่ (ถ้าว่าง หรือเพิ่งล้างกลุ่มของอีกเบอร์ออก ให้ยึดการติ๊กที่บันทึกแยกไว้สำหรับเบอร์นี้เป็นหลัก)
        const normAccPhone = normalizePhoneNumber(account.phone);
        const prevOwnerPhone = activeGroupsOwnerPhone.get(userId);
        const ownerMismatch = Boolean(prevOwnerPhone && normAccPhone && prevOwnerPhone !== normAccPhone);
        const useSavedProfileTicks = (existingRows.length === 0 || ownerMismatch) && savedPhoneSelectedSet.size > 0;

        const validGroups = Array.from(groupMap.values()).map(g => {
            const gid = String(g.group_id);
            let isSel = false;
            if (useSavedProfileTicks) {
                isSel = savedPhoneSelectedSet.has(gid);
            } else if (existingSelectedMap.has(gid)) {
                isSel = existingSelectedMap.get(gid);
            } else if (savedPhoneSelectedSet.has(gid)) {
                // กรณีเคยติ๊กกลุ่มนี้ไว้ในโปรไฟล์ของเบอร์นี้มาก่อน (เช่น เคยออกกลุ่มแล้วเข้าใหม่)
                isSel = true;
            }
            return { ...g, is_selected: isSel };
        });

        if (validGroups.length > 0) {
            const { error: upsertErr } = await supabase
                .from('groups')
                .upsert(validGroups, { onConflict: 'user_id,group_id' });

            if (upsertErr) throw upsertErr;
        }

        // บันทึก snapshot รายชื่อกลุ่ม, โฟลเดอร์ Telegram และการติ๊กของเบอร์นี้เก็บแยกไว้ทันที (รวมถึงกรณี 0 กลุ่ม)
        await runWithUserProfileLock(userId, async () => {
            activeGroupsOwnerPhone.set(userId, normAccPhone);
            await upsertPhoneProfile(userId, normAccPhone, {
                first_name: (me && (me.firstName || me.username)) || account.first_name || 'Telegram User',
                session_string: account.session_string,
                selected_group_ids: validGroups.filter(g => g.is_selected).map(g => String(g.group_id)),
                groups_snapshot: validGroups.map(g => {
                    const gid = String(g.group_id);
                    const gFolders = foldersByGroupId.get(gid) || [];
                    return gFolders.length > 0
                        ? { group_id: gid, group_name: g.group_name || 'กลุ่มไม่มีชื่อ', folders: gFolders }
                        : { group_id: gid, group_name: g.group_name || 'กลุ่มไม่มีชื่อ' };
                })
            });
        });

        // ล้างคิวที่หยุดพักค้างอยู่เพื่อไม่ให้มีกลุ่มของบัญชีอื่นหลงเหลือ
        const q = userQueues.get(userId);
        if (q && !q.isRunning) {
            userQueues.delete(userId);
        }

        const restoredSelCount = validGroups.filter(g => g.is_selected).length;
        const accLabel = `${(me && (me.firstName || me.username)) || account.first_name || 'Telegram'} (${account.phone})`;
        const folderNote = folderSummaryList.length > 0 ? ` • 📂 นำเข้าโฟลเดอร์แชท ${folderSummaryList.length} โฟลเดอร์` : '';
        const pruneNote = removedCount > 0 ? ` • 🧹 ล้างกลุ่มที่ไม่ได้อยู่ในบัญชีนี้ออก ${removedCount} กลุ่ม` : '';
        const restoreNote = (useSavedProfileTicks && restoredSelCount > 0) ? ` • ☑️ กู้คืนการติ๊กกลุ่มเดิมของเบอร์นี้ ${restoredSelCount} กลุ่ม` : '';

        return res.json({
            success: true,
            message: `ดึงกลุ่มเฉพาะบัญชี ${accLabel} สำเร็จ ${validGroups.length} กลุ่ม${folderNote}${restoreNote}${pruneNote}`,
            count: validGroups.length,
            foldersCount: folderSummaryList.length,
            folders: folderSummaryList,
            restoredSelectedCount: restoredSelCount,
            removedCount,
            account: {
                phone: account.phone,
                firstName: (me && (me.firstName || me.username)) || account.first_name || 'Telegram User'
            }
        });
    } catch (err) {
        console.error('Sync Groups Error:', err);
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/groups/toggle', authenticateUser, async (req, res) => {
    const { id, group_id, is_selected } = req.body;
    try {
        const updatePayload = {
            is_selected: Boolean(is_selected),
            updated_at: new Date()
        };
        if (Boolean(is_selected)) {
            updatePayload.last_sent_at = null;
        }

        let query = supabase
            .from('groups')
            .update(updatePayload)
            .eq('user_id', req.user.id);

        if (id) {
            query = query.eq('id', id);
        } else if (group_id) {
            query = query.eq('group_id', group_id);
        } else {
            return res.status(400).json({ success: false, error: 'ไม่พบรหัสอ้างอิงกลุ่ม' });
        }

        const { error } = await query;
        if (error) throw error;

        const q = userQueues.get(req.user.id);
        if (q && !q.isRunning) {
            userQueues.delete(req.user.id);
        }

        // อัปเดตการติ๊กกลุ่มแยกเก็บตามเบอร์ที่ล็อกอินอยู่ทันที (รอจนบันทึกเสร็จป้องกันข้อมูลหล่นตอนสลับเบอร์)
        await snapshotActiveAccountGroups(req.user.id);

        return res.json({ success: true, is_selected: Boolean(is_selected) });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/groups/toggle-all', authenticateUser, async (req, res) => {
    const { is_selected, group_ids } = req.body || {};
    try {
        const updatePayload = {
            is_selected: Boolean(is_selected),
            updated_at: new Date()
        };
        if (Boolean(is_selected)) {
            updatePayload.last_sent_at = null;
        }

        const scopedIds = Array.isArray(group_ids)
            ? [...new Set(group_ids.map(x => String(x || '').trim()).filter(Boolean))]
            : [];

        if (scopedIds.length > 0) {
            for (let i = 0; i < scopedIds.length; i += 200) {
                const chunk = scopedIds.slice(i, i + 200);
                const { error } = await supabase
                    .from('groups')
                    .update(updatePayload)
                    .eq('user_id', req.user.id)
                    .in('group_id', chunk);
                if (error) throw error;
            }
        } else {
            const { error } = await supabase
                .from('groups')
                .update(updatePayload)
                .eq('user_id', req.user.id);
            if (error) throw error;
        }

        const q = userQueues.get(req.user.id);
        if (q && !q.isRunning) {
            userQueues.delete(req.user.id);
        }

        // อัปเดตการติ๊กกลุ่มแยกเก็บตามเบอร์ที่ล็อกอินอยู่ทันที (รอจนบันทึกเสร็จป้องกันข้อมูลหล่นตอนสลับเบอร์)
        await snapshotActiveAccountGroups(req.user.id);

        return res.json({ success: true });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/groups/failed', authenticateUser, async (req, res) => {
    try {
        const failedList = await getCurrentlySelectedFailedGroups(req.user.id);
        return res.json({
            success: true,
            count: failedList.length,
            groups: failedList
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/groups/uncheck-failed', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    try {
        const requestedIds = Array.isArray(req.body && req.body.groupIds)
            ? req.body.groupIds.map(x => String(x)).filter(Boolean)
            : [];

        let targetGroups = [];
        if (requestedIds.length > 0) {
            const { data, error } = await supabase
                .from('groups')
                .select('id, group_id, group_name')
                .eq('user_id', userId)
                .in('group_id', requestedIds);
            if (error) throw error;
            targetGroups = data || [];
        } else {
            targetGroups = await getCurrentlySelectedFailedGroups(userId);
        }

        if (targetGroups.length === 0) {
            return res.json({
                success: true,
                uncheckedCount: 0,
                uncheckedNames: [],
                message: 'ไม่พบกลุ่มที่ส่งไม่สำเร็จค้างอยู่ในรายการที่เลือกครับ'
            });
        }

        const idsToUncheck = targetGroups.map(g => g.group_id);
        const { error: updErr } = await supabase
            .from('groups')
            .update({ is_selected: false, updated_at: new Date() })
            .eq('user_id', userId)
            .in('group_id', idsToUncheck);

        if (updErr) throw updErr;

        const idSet = new Set(idsToUncheck.map(String));
        idsToUncheck.forEach(gid => clearFailedGroup(userId, gid));

        const q = userQueues.get(userId);
        if (q && Array.isArray(q.targets)) {
            q.targets = q.targets.filter(t => !idSet.has(String(t.group_id)));
        }

        await snapshotActiveAccountGroups(userId);

        return res.json({
            success: true,
            uncheckedCount: targetGroups.length,
            uncheckedNames: targetGroups.map(g => g.group_name),
            message: `🧹 ติ๊กกลุ่มที่ส่งไม่ได้ออกเรียบร้อยแล้ว ${targetGroups.length} กลุ่ม (รอบถัดไปจะไม่ยิงเข้าห้องเหล่านี้อีก)`
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/queue/reset', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    try {
        const q = userQueues.get(userId);
        if (q && q.isRunning) {
            return res.status(400).json({ success: false, message: 'กรุณากด STOP ก่อนรีเซ็ตคิว' });
        }
        userQueues.delete(userId);
        await markQueueStoppedInDB(userId, { cycle_count: 1 });
        await supabase
            .from('groups')
            .update({ last_sent_at: null })
            .eq('user_id', userId);

        return res.json({ success: true, message: 'รีเซ็ตคิวเรียบร้อย พร้อมเริ่มส่งตั้งแต่กลุ่มแรกใหม่' });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/telegram/saved-messages', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    const limitCount = Math.min(5, Math.max(1, parseInt(req.query.count, 10) || 1));

    try {
        const account = await getActiveTelegramAccount(userId);

        if (!account) return res.status(400).json({ success: false, message: 'ไม่พบบัญชี Telegram' });

        const client = new TelegramClient(
            new StringSession(account.session_string),
            TELEGRAM_API_ID,
            TELEGRAM_API_HASH,
            { connectionRetries: 5 }
        );

        await client.connect();
        const me = await client.getMe();
        const realPosts = await getLatestSavedPosts(client);
        await client.disconnect();

        if (realPosts.length === 0) {
            return res.json({ success: false, message: `ไม่พบโพสต์ใน Saved Messages ของบัญชี ${me.firstName || ''} (+${me.phone || account.phone})` });
        }

        const selectedPosts = realPosts.slice(0, limitCount);
        const formattedMessages = selectedPosts.map((post, idx) => {
            const albumBadge = post.isAlbum
                ? ` | 🖼️ อัลบั้ม ${post.ids.length} รูป/สื่อ`
                : (post.mediaCount > 0 ? ' | 🖼️ มีรูป/สื่อ' : '');
            const bodyText = (post.message && post.message.trim())
                ? post.message
                : (post.isAlbum ? `(โพสต์อัลบั้ม ${post.ids.length} รูป/วิดีโอ ไม่มีแคปชัน)` : '(โพสต์รูปภาพ/วิดีโอ/สติกเกอร์)');
            const sentTime = post.date
                ? new Date(post.date * 1000).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok', dateStyle: 'short', timeStyle: 'short' })
                : '';
            const label = limitCount > 1 ? `📌 โพสต์ชุดที่ ${idx + 1}` : `📱 บัญชี: ${me.firstName || 'Telegram'} (+${me.phone || account.phone})`;
            return {
                id: post.id,
                isAlbum: Boolean(post.isAlbum),
                mediaCount: post.ids.length,
                text: `${label}${albumBadge}${sentTime ? ` | 🕒 ${sentTime}` : ''}\n----------------------------------------\n${bodyText}`
            };
        });

        return res.json({
            success: true,
            availableCount: realPosts.length,
            messages: formattedMessages
        });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.get('/api/status', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    await hydrateUserConfigFromDB(userId);

    const queue = userQueues.get(userId);
    const savedLoopHours = userLoopConfigs.get(userId) || 0;
    const savedRotateCount = userRotationConfigs.get(userId) || 1;
    const savedStealth = getUserStealthConfig(userId);

    if (!queue) {
        return res.json({
            success: true,
            stats: {
                sent: 0,
                failed: 0,
                remaining: 0,
                total: 0,
                currentGroup: '-',
                nextDelay: 0,
                isRunning: false,
                isPaused: false,
                loopHours: savedLoopHours,
                rotateCount: savedRotateCount,
                stealth: savedStealth,
                isWaitingNextLoop: false,
                isOnBreak: false,
                cycleCount: 1,
                autoResumed: false,
                persistentReady: persistentQueueTableReady
            }
        });
    }

    return res.json({
        success: true,
        stats: {
            sent: queue.sent,
            failed: queue.failed,
            remaining: queue.targets.length,
            total: queue.total,
            currentGroup: queue.currentGroup || '-',
            nextDelay: queue.nextDelay || 0,
            isRunning: Boolean(queue.isRunning),
            isPaused: !queue.isRunning && queue.targets.length > 0,
            loopHours: queue.loopHours ?? savedLoopHours,
            rotateCount: queue.rotateCount ?? savedRotateCount,
            stealth: queue.stealth ?? savedStealth,
            isWaitingNextLoop: Boolean(queue.isWaitingNextLoop),
            isOnBreak: Boolean(queue.isOnBreak),
            cycleCount: queue.cycleCount || 1,
            autoResumed: Boolean(queue.autoResumed),
            persistentReady: persistentQueueTableReady
        }
    });
});

app.get('/api/logs', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    try {
        const { data, error } = await supabase
            .from('execution_logs')
            .select('*')
            .eq('user_id', userId)
            .order('created_at', { ascending: false })
            .limit(50);

        if (error) throw error;
        return res.json({ success: true, logs: data || [] });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// ================= REUSABLE PERSISTENT QUEUE WORKER =================

function launchQueueWorker(userId, queueState, runUname, options = {}) {
    const initialWaitSeconds = Math.max(0, parseInt(options.initialWaitSeconds, 10) || 0);

    (async () => {
        let lastPickedPostId = null;
        let lastDelaySec = 0;

        // กรณีกู้คืนคิวหลังเซิร์ฟเวอร์รีสตาร์ทขณะที่กำลังนับถอยหลังรอรอบ Auto-Loop ถัดไป
        if (initialWaitSeconds > 0 && queueState.isRunning) {
            queueState.isWaitingNextLoop = true;
            const waitMins = Math.max(1, Math.round(initialWaitSeconds / 60));
            queueState.currentGroup = `♻️ กู้คืนคิวหลังรีสตาร์ท • รอรอบที่ ${queueState.cycleCount + 1} ในอีก ~${waitMins} นาที`;

            await sleepInterruptible(initialWaitSeconds, queueState, () => {
                const updatedLoop = userLoopConfigs.get(userId) ?? queueState.loopHours ?? 0;
                if (updatedLoop <= 0) {
                    queueState.isRunning = false;
                    return false;
                }
                return true;
            });

            queueState.isWaitingNextLoop = false;
            queueState.nextRunAt = null;

            if (!queueState.isRunning) {
                if (!isServerShuttingDown) {
                    queueState.currentGroup = '- หยุดระบบ Auto-Loop เรียบร้อย -';
                    queueState.nextDelay = 0;
                    userQueues.delete(userId);
                    await markQueueStoppedInDB(userId);
                }
                return;
            }

            await supabase
                .from('groups')
                .update({ last_sent_at: null })
                .eq('user_id', userId)
                .eq('is_selected', true);

            const { data: nextGroups } = await supabase
                .from('groups')
                .select('*')
                .eq('user_id', userId)
                .eq('is_selected', true)
                .order('group_name', { ascending: true });

            if (!nextGroups || nextGroups.length === 0) {
                queueState.isRunning = false;
                queueState.currentGroup = '- ไม่พบกลุ่มที่เลือกไว้สำหรับรอบถัดไป -';
                queueState.nextDelay = 0;
                userQueues.delete(userId);
                await markQueueStoppedInDB(userId);
                return;
            }

            const nextStealth = getUserStealthConfig(userId);
            queueState.cycleCount++;
            queueState.targets = nextStealth.shuffleGroups ? shuffleArray(nextGroups) : [...nextGroups];
            queueState.total = nextGroups.length;
            queueState.sent = 0;
            queueState.failed = 0;
            queueState.nextDelay = 0;

            await persistQueueState(userId, {
                is_running: true,
                is_waiting_next_loop: false,
                next_run_at: null,
                cycle_count: queueState.cycleCount,
                username: runUname
            });
        }

        while (queueState.isRunning) {
            const licCheck = await checkUserLicenseValid(userId);
            if (!licCheck.valid) {
                queueState.isRunning = false;
                queueState.currentGroup = '- หยุดทำงานอัตโนมัติเนื่องจากสิทธิ์ VIP หมดอายุ -';
                queueState.nextDelay = 0;
                await markQueueStoppedInDB(userId);
                break;
            }

            // ตรวจสอบช่วงเวลาพักตอนดึก (01:00 - 07:00 น. เวลาไทย) ก่อนเริ่มรอบ
            const preStealth = getUserStealthConfig(userId);
            queueState.stealth = preStealth;
            if (preStealth.quietHours) {
                const quietWaitSec = getQuietHoursWaitSeconds(1, 7);
                if (quietWaitSec > 0) {
                    const quietMins = Math.round(quietWaitSec / 60);
                    queueState.isOnBreak = true;
                    queueState.currentGroup = `🌙 พักช่วงดึกอัตโนมัติ (01:00–07:00 น.) • จะเริ่มส่งต่อใน ~${quietMins} นาที`;
                    await supabase.from('execution_logs').insert({
                        user_id: userId,
                        group_name: 'QUIET HOURS (พักช่วงดึก)',
                        status: 'success',
                        message: `เข้าสู่ช่วงเวลาพักตอนดึก (01:00–07:00 น.) ระบบหยุดพักอัตโนมัติ ~${quietMins} นาที แล้วจะตื่นมาส่งต่อตอนเช้า`
                    });
                    const ok = await sleepInterruptible(quietWaitSec, queueState, () => getUserStealthConfig(userId).quietHours !== false);
                    queueState.isOnBreak = false;
                    if (!queueState.isRunning) break;
                    if (!ok) continue;
                }
            }

            const freshAcc = await getActiveTelegramAccount(userId);

            if (!freshAcc) {
                queueState.isRunning = false;
                queueState.currentGroup = '- ไม่พบบัญชี Telegram ที่เชื่อมต่อ -';
                await markQueueStoppedInDB(userId);
                break;
            }

            const client = new TelegramClient(
                new StringSession(freshAcc.session_string),
                TELEGRAM_API_ID,
                TELEGRAM_API_HASH,
                { connectionRetries: 5 }
            );

            let sentInBurst = 0;
            const initProfile = HUMAN_PROFILES[getUserStealthConfig(userId).humanMode] || HUMAN_PROFILES.stealth;
            let nextBreakAfter = randInt(initProfile.batchMin, initProfile.batchMax);
            let interruptedForQuietHours = false;
            let shouldReconnectRetry = false;
            let networkRetryCount = queueState._netRetries || 0;

            try {
                await client.connect();
                await setAccountOnlineStatus(client, true);

                // ตรวจสอบสิทธิ์ความเป็นสมาชิกกลุ่มจริงของบัญชี Telegram ที่ล็อกอินอยู่ ป้องกันยิงกลุ่มของอีกบัญชี
                try {
                    const liveDialogs = await client.getDialogs({});
                    const ownedGroupIds = new Set();
                    for (const d of liveDialogs) {
                        if (d && d.entity && d.isGroup && !(d.isChannel && d.entity.broadcast === true)) {
                            ownedGroupIds.add(String(d.id));
                        }
                    }
                    if (ownedGroupIds.size > 0 && Array.isArray(queueState.targets) && queueState.targets.length > 0) {
                        const foreignTargets = queueState.targets.filter(t => !ownedGroupIds.has(String(t.group_id)));
                        if (foreignTargets.length > 0) {
                            const foreignIds = foreignTargets.map(t => String(t.group_id));
                            queueState.targets = queueState.targets.filter(t => ownedGroupIds.has(String(t.group_id)));
                            queueState.total = queueState.sent + queueState.targets.length;
                            for (let i = 0; i < foreignIds.length; i += 200) {
                                await supabase
                                    .from('groups')
                                    .delete()
                                    .eq('user_id', userId)
                                    .in('group_id', foreignIds.slice(i, i + 200));
                            }
                            await supabase.from('execution_logs').insert({
                                user_id: userId,
                                group_name: 'ACCOUNT ISOLATION GUARD',
                                status: 'success',
                                message: `🧹 คัดกลุ่มที่ไม่ได้อยู่ในบัญชี Telegram (${freshAcc.phone}) ออกอัตโนมัติ ${foreignTargets.length} กลุ่ม`
                            });
                        }
                    }
                } catch (verifyDlgErr) {
                    console.warn('Live dialog membership check warning:', verifyDlgErr.message);
                }

                const realPosts = await getLatestSavedPosts(client);

                if (realPosts.length === 0) {
                    queueState.isRunning = false;
                    queueState.currentGroup = '- ไม่พบโพสต์ใน Saved Messages กรุณาส่งข้อความหรือรูปใหม่ -';
                    await markQueueStoppedInDB(userId);
                    await client.disconnect();
                    break;
                }

                while (queueState.isRunning && queueState.targets.length > 0) {
                    const liveStealth = getUserStealthConfig(userId);
                    queueState.stealth = liveStealth;
                    const profile = HUMAN_PROFILES[liveStealth.humanMode] || HUMAN_PROFILES.stealth;

                    // ถ้าเปิดโหมดพักช่วงดึกและเข้าสู่ตี 1 ระหว่างส่ง ให้ตัดไปพักแบบไม่ถือสายค้าง
                    if (liveStealth.quietHours && getQuietHoursWaitSeconds(1, 7) > 0) {
                        await setAccountOnlineStatus(client, false);
                        interruptedForQuietHours = true;
                        break;
                    }

                    const target = queueState.targets.shift();

                    const currentRotateCount = userRotationConfigs.get(userId) ?? queueState.rotateCount ?? 1;
                    const postPool = realPosts.slice(0, currentRotateCount);

                    let candidates = postPool;
                    if (postPool.length > 1 && lastPickedPostId !== null) {
                        const filtered = postPool.filter(p => p.id !== lastPickedPostId);
                        if (filtered.length > 0) candidates = filtered;
                    }
                    const chosenIndex = Math.floor(Math.random() * candidates.length);
                    const chosenPost = candidates[chosenIndex];
                    lastPickedPostId = chosenPost.id;

                    const poolRank = postPool.findIndex(p => p.id === chosenPost.id) + 1;
                    const albumTag = chosenPost.isAlbum ? ` • 🖼️ อัลบั้ม ${chosenPost.ids.length} สื่อ` : '';
                    const postTag = (postPool.length > 1 ? ` • โพสต์ชุดที่ ${poolRank}/${postPool.length}` : '') + albumTag;
                    const msgIdsToForward = Array.isArray(chosenPost.ids) && chosenPost.ids.length > 0 ? chosenPost.ids : [chosenPost.id];

                    // จำลองคนเปิดกลุ่มและกำลังพิมพ์ 2–6 วินาทีก่อนส่งจริง
                    queueState.currentGroup = `✍️ กำลังเตรียมส่ง [รอบ ${queueState.cycleCount}${postTag}] ${target.group_name}`;
                    await simulateHumanBeforeSend(client, target.group_id, profile, queueState);
                    if (!queueState.isRunning) {
                        queueState.targets.unshift(target);
                        break;
                    }

                    queueState.currentGroup = `[รอบที่ ${queueState.cycleCount}${postTag}] ${target.group_name}`;

                    try {
                        const forwardOpts = {
                            messages: msgIdsToForward,
                            fromPeer: 'me'
                        };
                        if (liveStealth.hideForward) {
                            forwardOpts.dropAuthor = true;
                        }

                        try {
                            await client.forwardMessages(target.group_id, forwardOpts);
                        } catch (fwdErr) {
                            const fMsg = String(fwdErr.message || '');
                            if (liveStealth.hideForward && (fMsg.includes('DROP_AUTHOR') || fMsg.includes('FORWARD'))) {
                                await client.forwardMessages(target.group_id, {
                                    messages: msgIdsToForward,
                                    fromPeer: 'me'
                                });
                            } else {
                                throw fwdErr;
                            }
                        }

                        queueState._netRetries = 0;
                        networkRetryCount = 0;
                        queueState.sent++;
                        sentInBurst++;
                        clearFailedGroup(userId, target.group_id);
                        await supabase
                            .from('groups')
                            .update({ last_sent_at: new Date().toISOString() })
                            .eq('user_id', userId)
                            .eq('group_id', target.group_id);

                        const modeNote = liveStealth.hideForward ? 'ส่งแบบเนียน (ไร้ป้าย Forward)' : 'ฟอร์เวิร์ดสำเร็จ';
                        await supabase.from('execution_logs').insert({
                            user_id: userId,
                            group_name: target.group_name,
                            status: 'success',
                            message: `[รอบ ${queueState.cycleCount}${postTag}] ${modeNote}: ${target.group_name}`
                        });
                    } catch (sendErr) {
                        const errMsg = sendErr.message || '';
                        const floodSec = parseFloodWaitSeconds(sendErr);
                        const slowModeSec = parseSlowModeSeconds(sendErr);

                        if (floodSec !== null) {
                            queueState.targets.unshift(target);
                            await setAccountOnlineStatus(client, false);

                            if (floodSec <= 900) {
                                const coolSec = floodSec + randInt(20, 45);
                                queueState.isOnBreak = true;
                                queueState.currentGroup = `🛡️ ติด FloodWait (${floodSec} วิ) • พักคูลดาวน์อัตโนมัติ ${coolSec} วิ แล้วส่งต่อเอง`;
                                await supabase.from('execution_logs').insert({
                                    user_id: userId,
                                    group_name: target.group_name,
                                    status: 'error',
                                    message: `🛡️ ระบบตรวจพบ FloodWait ${floodSec} วิ • พักคูลดาวน์อัตโนมัติ ${coolSec} วิ เพื่อเซฟบัญชีแล้วส่งต่อเอง`
                                });

                                await sleepInterruptible(coolSec, queueState);
                                queueState.isOnBreak = false;
                                if (!queueState.isRunning) break;
                                await setAccountOnlineStatus(client, true);
                                sentInBurst = 0;
                                nextBreakAfter = randInt(profile.batchMin, profile.batchMax);
                                continue;
                            } else {
                                queueState.isRunning = false;
                                queueState.currentGroup = `- ติด FloodWait นาน (${Math.ceil(floodSec / 60)} นาที) หยุดพักบัญชีอัตโนมัติเพื่อความปลอดภัย -`;
                                await markQueueStoppedInDB(userId);
                                pushAdminNotification('แจ้งเตือน FloodWait ยาว', `ผู้ใช้ ${runUname} ติด FloodWait ${floodSec} วิ ที่กลุ่ม ${target.group_name}`);
                                await supabase.from('execution_logs').insert({
                                    user_id: userId,
                                    group_name: target.group_name,
                                    status: 'error',
                                    message: `หยุดพักบัญชีอัตโนมัติเนื่องจาก FloodWait นาน ${floodSec} วิ (คิวคงเหลือ ${queueState.targets.length} กลุ่ม)`
                                });
                                break;
                            }
                        }

                        if (errMsg.includes('TIMEOUT') || errMsg.includes('DISCONNECTED')) {
                            queueState.targets.unshift(target);
                            if (networkRetryCount < 2 && queueState.isRunning && !isServerShuttingDown) {
                                queueState._netRetries = networkRetryCount + 1;
                                shouldReconnectRetry = true;
                                queueState.isOnBreak = true;
                                queueState.currentGroup = `🔄 สัญญาณหลุดชั่วคราว • เชื่อมต่อใหม่ใน 25 วิ (ครั้งที่ ${queueState._netRetries}/2)`;
                                await supabase.from('execution_logs').insert({
                                    user_id: userId,
                                    group_name: target.group_name,
                                    status: 'error',
                                    message: `🔄 สัญญาณเชื่อมต่อหลุดชั่วคราว (${errMsg}) ระบบจะต่อสายส่งต่ออัตโนมัติใน 25 วิ`
                                });
                                await sleepInterruptible(25, queueState);
                                queueState.isOnBreak = false;
                                break;
                            }

                            queueState.isRunning = false;
                            queueState.currentGroup = `- หยุดชั่วคราวเนื่องจากระบบเครือข่าย (${errMsg}) กด RUN เพื่อส่งต่อได้ทันที -`;
                            await markQueueStoppedInDB(userId);
                            await supabase.from('execution_logs').insert({
                                user_id: userId,
                                group_name: target.group_name,
                                status: 'error',
                                message: `หยุดชั่วคราว (คิวคงเหลือ ${queueState.targets.length} กลุ่ม): ${errMsg}`
                            });
                            break;
                        }

                        queueState.failed++;
                        const errInfo = classifySendError(errMsg, slowModeSec);
                        const shouldAutoUncheck = Boolean(liveStealth.autoSkipBadGroups && errInfo.isPermanent);

                        const groupErrUpdate = {
                            last_sent_at: new Date().toISOString(),
                            updated_at: new Date()
                        };
                        if (shouldAutoUncheck) {
                            groupErrUpdate.is_selected = false;
                            clearFailedGroup(userId, target.group_id);
                        } else {
                            recordFailedGroup(userId, target.group_id, target.group_name, errInfo.reason, errInfo.isPermanent);
                        }

                        await supabase
                            .from('groups')
                            .update(groupErrUpdate)
                            .eq('user_id', userId)
                            .eq('group_id', target.group_id);
                        if (shouldAutoUncheck) {
                            snapshotActiveAccountGroups(userId, freshAcc).catch(() => {});
                        }

                        const autoUncheckNote = shouldAutoUncheck
                            ? ' • 🧹 ติ๊กออกอัตโนมัติแล้ว (ไม่เสียรอบยิงซ้ำ)'
                            : (errInfo.isPermanent ? ' (แนะนำให้กดติ๊กออก)' : '');

                        await supabase.from('execution_logs').insert({
                            user_id: userId,
                            group_name: target.group_name,
                            status: 'error',
                            message: `[รอบ ${queueState.cycleCount}] ส่งไม่สำเร็จ: ${errInfo.reason}${autoUncheckNote}`
                        });
                    }

                    if (queueState.targets.length > 0 && queueState.isRunning) {
                        // พักเบรกยาวแบบคนจริง (Coffee Break) ทุก 5–14 กลุ่มตามโหมดความเนียน
                        if (sentInBurst >= nextBreakAfter) {
                            const breakSec = randInt(profile.breakMinSec, profile.breakMaxSec);
                            const breakMins = (breakSec / 60).toFixed(1);
                            queueState.isOnBreak = true;
                            queueState.currentGroup = `☕ พักเบรกเซฟบัญชี ~${breakMins} นาที (หลังส่งครบชุด ${sentInBurst} กลุ่ม)`;

                            await setAccountOnlineStatus(client, false);
                            await supabase.from('execution_logs').insert({
                                user_id: userId,
                                group_name: 'SMART COFFEE BREAK',
                                status: 'success',
                                message: `☕ พักเบรกเซฟบัญชี ${breakSec} วิ (~${breakMins} นาที) หลังส่งครบ ${sentInBurst} กลุ่ม เพื่อเลียนแบบพฤติกรรมมนุษย์`
                            });

                            await sleepInterruptible(breakSec, queueState);
                            queueState.isOnBreak = false;
                            sentInBurst = 0;
                            nextBreakAfter = randInt(profile.batchMin, profile.batchMax);
                            if (queueState.isRunning) {
                                await setAccountOnlineStatus(client, true);
                            }
                        } else {
                            // พักสุ่มแบบระฆังคว่ำ + Long-Tail ระหว่างกลุ่ม
                            const delaySeconds = getHumanDelaySeconds(liveStealth.humanMode, lastDelaySec);
                            lastDelaySec = delaySeconds;
                            await sleepInterruptible(delaySeconds, queueState);
                        }
                    }
                }

                await setAccountOnlineStatus(client, false);
            } catch (connectErr) {
                console.error(`Queue worker connect error for ${userId}:`, connectErr.message);
                if (networkRetryCount < 2 && queueState.isRunning && !isServerShuttingDown) {
                    queueState._netRetries = networkRetryCount + 1;
                    shouldReconnectRetry = true;
                    queueState.isOnBreak = true;
                    queueState.currentGroup = `🔄 เชื่อมต่อ Telegram ไม่สำเร็จ • ลองใหม่ใน 30 วิ (ครั้งที่ ${queueState._netRetries}/2)`;
                    await sleepInterruptible(30, queueState);
                    queueState.isOnBreak = false;
                } else {
                    queueState.isRunning = false;
                    queueState.currentGroup = `- เชื่อมต่อ Telegram ไม่สำเร็จ (${connectErr.message}) -`;
                    await markQueueStoppedInDB(userId);
                }
            } finally {
                await client.disconnect().catch(() => {});
            }

            if ((interruptedForQuietHours || shouldReconnectRetry) && queueState.isRunning) {
                continue;
            }

            // หากเซิร์ฟเวอร์กำลังรีสตาร์ท ห้ามเขียนทับ is_running = false ในฐานข้อมูล เพื่อให้กู้คืนต่อได้ทันที
            if (isServerShuttingDown) {
                break;
            }

            if (queueState.targets.length === 0) {
                await supabase
                    .from('groups')
                    .update({ last_sent_at: null })
                    .eq('user_id', userId)
                    .eq('is_selected', true);

                const currentLoopHours = userLoopConfigs.get(userId) ?? queueState.loopHours ?? 0;

                if (queueState.isRunning && currentLoopHours > 0) {
                    queueState.isWaitingNextLoop = true;

                    // สุ่มเวลาพักรอบ Auto-Loop กว้างขึ้น (±25% สูงสุด 40 นาที) ไม่ให้ซ้ำนาทีเดิม
                    const baseSeconds = currentLoopHours * 3600;
                    const jitterRange = Math.min(2400, Math.floor(baseSeconds * 0.25));
                    const randomJitter = randInt(-jitterRange, jitterRange);
                    const waitSeconds = Math.max(600, baseSeconds + randomJitter);
                    const waitMins = Math.round(waitSeconds / 60);
                    const nextRunAtIso = new Date(Date.now() + waitSeconds * 1000).toISOString();
                    queueState.nextRunAt = nextRunAtIso;

                    await persistQueueState(userId, {
                        is_running: true,
                        is_waiting_next_loop: true,
                        next_run_at: nextRunAtIso,
                        cycle_count: queueState.cycleCount,
                        loop_hours: currentLoopHours,
                        username: runUname
                    });

                    queueState.currentGroup = `🔁 เสร็จสิ้นรอบที่ ${queueState.cycleCount} • พักแบบสุ่ม ~${waitMins} นาที ก่อนเริ่มรอบที่ ${queueState.cycleCount + 1}`;

                    await supabase.from('execution_logs').insert({
                        user_id: userId,
                        group_name: 'AUTO-LOOP (SMART JITTER)',
                        status: 'success',
                        message: `ครบกำหนดรอบที่ ${queueState.cycleCount} ระบบออฟไลน์พักแบบสุ่ม ${waitMins} นาที แล้วจะสลับลำดับกลุ่มยิงรอบถัดไปอัตโนมัติ`
                    });

                    await sleepInterruptible(waitSeconds, queueState, () => {
                        const updatedLoop = userLoopConfigs.get(userId) ?? currentLoopHours;
                        if (updatedLoop <= 0) {
                            queueState.isRunning = false;
                            return false;
                        }
                        return true;
                    });

                    if (isServerShuttingDown) {
                        break;
                    }

                    queueState.isWaitingNextLoop = false;
                    queueState.nextRunAt = null;

                    if (!queueState.isRunning) {
                        queueState.currentGroup = '- หยุดระบบ Auto-Loop เรียบร้อย -';
                        queueState.nextDelay = 0;
                        userQueues.delete(userId);
                        await markQueueStoppedInDB(userId);
                        break;
                    }

                    const { data: nextGroups } = await supabase
                        .from('groups')
                        .select('*')
                        .eq('user_id', userId)
                        .eq('is_selected', true)
                        .order('group_name', { ascending: true });

                    if (!nextGroups || nextGroups.length === 0) {
                        queueState.isRunning = false;
                        queueState.currentGroup = '- ไม่พบกลุ่มที่เลือกไว้สำหรับรอบถัดไป -';
                        queueState.nextDelay = 0;
                        userQueues.delete(userId);
                        await markQueueStoppedInDB(userId);
                        break;
                    }

                    const nextStealth = getUserStealthConfig(userId);
                    queueState.cycleCount++;
                    queueState.targets = nextStealth.shuffleGroups ? shuffleArray(nextGroups) : [...nextGroups];
                    queueState.total = nextGroups.length;
                    queueState.sent = 0;
                    queueState.failed = 0;
                    queueState.nextDelay = 0;

                    await persistQueueState(userId, {
                        is_running: true,
                        is_waiting_next_loop: false,
                        next_run_at: null,
                        cycle_count: queueState.cycleCount,
                        loop_hours: currentLoopHours,
                        username: runUname
                    });
                } else {
                    queueState.isRunning = false;
                    queueState.currentGroup = '- เสร็จสิ้นรอบการส่งทั้งหมด -';
                    queueState.nextDelay = 0;
                    userQueues.delete(userId);
                    await markQueueStoppedInDB(userId, { cycle_count: 1 });
                    break;
                }
            } else {
                queueState.isRunning = false;
                queueState.currentGroup = `- หยุดชั่วคราว (ค้างส่งอีก ${queueState.targets.length} กลุ่ม) -`;
                queueState.nextDelay = 0;
                await markQueueStoppedInDB(userId);
                break;
            }
        }
    })().catch(async (err) => {
        console.error(`Queue worker fatal error for ${userId}:`, err);
        queueState.isRunning = false;
        queueState.nextDelay = 0;
        if (!isServerShuttingDown) {
            await markQueueStoppedInDB(userId);
        }
    });
}

async function autoResumeSavedQueues() {
    try {
        const { data: savedRows, error } = await supabase
            .from('user_queue_states')
            .select('*')
            .eq('is_running', true);

        if (error) {
            const msg = String(error.message || '');
            if (msg.includes('user_queue_states') && (msg.includes('does not exist') || msg.includes('schema cache'))) {
                persistentQueueTableReady = false;
                console.warn('⚠️ ยังไม่พบตาราง user_queue_states ใน Supabase — ระบบทำงานได้ปกติแต่ยังไม่สามารถ Auto-Resume หลังรีสตาร์ท');
            } else {
                console.error('autoResumeSavedQueues error:', error.message);
            }
            return;
        }

        if (!savedRows || savedRows.length === 0) {
            console.log('✅ Auto-Resume พร้อมใช้งาน (ไม่มีคิวที่ค้างรันจากรอบก่อน)');
            return;
        }

        console.log(`♻️ พบคิวที่เปิดค้างไว้ ${savedRows.length} บัญชี กำลังกู้คืนอัตโนมัติ...`);
        const resumedNames = [];

        for (const row of savedRows) {
            if (isServerShuttingDown) break;
            const userId = row.user_id;
            const runUname = row.username || 'member';

            // ข้ามถ้าผู้ใช้กด RUN เองไปแล้ว
            const existing = userQueues.get(userId);
            if (existing && existing.isRunning) continue;

            const licCheck = await checkUserLicenseValid(userId);
            if (!licCheck.valid) {
                await markQueueStoppedInDB(userId);
                continue;
            }

            const { data: acc } = await supabase
                .from('accounts')
                .select('user_id')
                .eq('user_id', userId)
                .eq('is_active', true)
                .maybeSingle();

            if (!acc) {
                await markQueueStoppedInDB(userId);
                continue;
            }

            const loopHours = Math.max(0, parseInt(row.loop_hours, 10) || 0);
            const rotateCount = [1, 3, 5].includes(parseInt(row.rotate_count, 10)) ? parseInt(row.rotate_count, 10) : 1;
            const stealth = sanitizeStealthConfig(row.stealth_config || {}, getDefaultStealthConfig());

            userLoopConfigs.set(userId, loopHours);
            userRotationConfigs.set(userId, rotateCount);
            userStealthConfigs.set(userId, stealth);
            hydratedUserConfigs.add(userId);

            // กรณีที่ 1: เซิร์ฟเวอร์รีสตาร์ทระหว่างที่กำลังนับถอยหลังรอรอบ Auto-Loop ถัดไป
            if (row.is_waiting_next_loop && row.next_run_at && loopHours > 0) {
                const remainSec = Math.floor((new Date(row.next_run_at).getTime() - Date.now()) / 1000);
                if (remainSec > 15) {
                    const queueState = {
                        isRunning: true,
                        targets: [],
                        total: 0,
                        sent: 0,
                        failed: 0,
                        currentGroup: `♻️ กู้คืนคิวอัตโนมัติ • รอรอบที่ ${(row.cycle_count || 1) + 1}`,
                        nextDelay: remainSec,
                        nextRunAt: row.next_run_at,
                        loopHours,
                        rotateCount,
                        stealth,
                        isWaitingNextLoop: true,
                        isOnBreak: false,
                        cycleCount: row.cycle_count || 1,
                        username: runUname,
                        autoResumed: true
                    };
                    userQueues.set(userId, queueState);

                    await supabase.from('execution_logs').insert({
                        user_id: userId,
                        group_name: 'AUTO-RESUME (กันคิวหลุด)',
                        status: 'success',
                        message: `♻️ ระบบกู้คืนสถานะ Auto-Loop อัตโนมัติหลังเซิร์ฟเวอร์รีสตาร์ท (เริ่มรอบที่ ${queueState.cycleCount + 1} ในอีก ~${Math.max(1, Math.round(remainSec / 60))} นาที)`
                    });

                    launchQueueWorker(userId, queueState, runUname, { initialWaitSeconds: remainSec });
                    resumedNames.push(runUname);
                    await new Promise(r => setTimeout(r, 2500));
                    continue;
                }
            }

            // กรณีที่ 2: เซิร์ฟเวอร์รีสตาร์ทกลางรอบส่ง หรือถึงเวลาเริ่มรอบ Auto-Loop ถัดไปแล้ว
            const { data: allSelectedGroups } = await supabase
                .from('groups')
                .select('*')
                .eq('user_id', userId)
                .eq('is_selected', true)
                .order('group_name', { ascending: true });

            if (!allSelectedGroups || allSelectedGroups.length === 0) {
                await markQueueStoppedInDB(userId);
                continue;
            }

            let pendingGroups = [];
            let nextCycleCount = row.cycle_count || 1;

            if (row.is_waiting_next_loop && loopHours > 0) {
                await supabase
                    .from('groups')
                    .update({ last_sent_at: null })
                    .eq('user_id', userId)
                    .eq('is_selected', true);
                pendingGroups = allSelectedGroups;
                nextCycleCount++;
            } else {
                pendingGroups = allSelectedGroups.filter(g => !g.last_sent_at);
                if (pendingGroups.length === 0) {
                    if (loopHours > 0) {
                        await supabase
                            .from('groups')
                            .update({ last_sent_at: null })
                            .eq('user_id', userId)
                            .eq('is_selected', true);
                        pendingGroups = allSelectedGroups;
                        nextCycleCount++;
                    } else {
                        await markQueueStoppedInDB(userId, { cycle_count: 1 });
                        continue;
                    }
                }
            }

            const orderedTargets = stealth.shuffleGroups ? shuffleArray(pendingGroups) : [...pendingGroups];
            const alreadyDone = allSelectedGroups.length - pendingGroups.length;

            const queueState = {
                isRunning: true,
                targets: orderedTargets,
                total: allSelectedGroups.length,
                sent: alreadyDone,
                failed: 0,
                currentGroup: `♻️ กู้คืนคิวอัตโนมัติ (กำลังส่งต่ออีก ${orderedTargets.length} กลุ่ม)`,
                nextDelay: 0,
                nextRunAt: null,
                loopHours,
                rotateCount,
                stealth,
                isWaitingNextLoop: false,
                isOnBreak: false,
                cycleCount: nextCycleCount,
                username: runUname,
                autoResumed: true
            };
            userQueues.set(userId, queueState);

            await persistQueueState(userId, {
                is_running: true,
                is_waiting_next_loop: false,
                next_run_at: null,
                cycle_count: nextCycleCount,
                username: runUname
            });

            await supabase.from('execution_logs').insert({
                user_id: userId,
                group_name: 'AUTO-RESUME (กันคิวหลุด)',
                status: 'success',
                message: `♻️ ระบบกู้คืนคิวอัตโนมัติหลังเซิร์ฟเวอร์รีสตาร์ท กำลังส่งต่ออีก ${orderedTargets.length} จาก ${allSelectedGroups.length} กลุ่ม (รอบที่ ${nextCycleCount})`
            });

            launchQueueWorker(userId, queueState, runUname);
            resumedNames.push(runUname);

            // หน่วง 3 วินาทีต่อบัญชี เพื่อไม่ให้เปิด MTProto พร้อมกันหนักเกินไป
            await new Promise(r => setTimeout(r, 3000));
        }

        if (resumedNames.length > 0) {
            console.log(`♻️ กู้คืนคิวอัตโนมัติสำเร็จ ${resumedNames.length} บัญชี: ${resumedNames.join(', ')}`);
            pushAdminNotification(
                '♻️ กู้คืนคิวอัตโนมัติหลังรีสตาร์ท',
                `ระบบกู้คืนคิวให้ ${resumedNames.length} บัญชีเรียบร้อย: ${resumedNames.join(', ')}`
            );
        }
    } catch (err) {
        console.error('autoResumeSavedQueues fatal error:', err.message);
    }
}

app.post('/api/run', authenticateUser, requireActiveLicense, async (req, res) => {
    const userId = req.user.id;
    const runUname = (req.user.email || '').split('@')[0];
    const runFp = getClientFingerprint(req);
    if (!req.isAdmin) {
        const ipBan = isIpBlocked(runFp.ip);
        if (ipBan) {
            return res.status(403).json({
                success: false,
                message: `เครือข่าย (IP: ${runFp.ip}) ถูกจำกัดสิทธิ์การใช้งาน กรุณาติดต่อผู้ดูแล @huimin168`
            });
        }
    }
    const {
        forceRestart,
        loopHours: reqLoopHours,
        rotateCount: reqRotateCount,
        humanMode,
        hideForward,
        quietHours,
        shuffleGroups,
        autoSkipBadGroups
    } = req.body || {};

    if (typeof reqLoopHours !== 'undefined') {
        userLoopConfigs.set(userId, Math.max(0, parseInt(reqLoopHours, 10) || 0));
    }
    if (typeof reqRotateCount !== 'undefined') {
        const validRot = [1, 3, 5].includes(parseInt(reqRotateCount, 10)) ? parseInt(reqRotateCount, 10) : 1;
        userRotationConfigs.set(userId, validRot);
    }

    const mergedStealth = sanitizeStealthConfig(
        { humanMode, hideForward, quietHours, shuffleGroups, autoSkipBadGroups },
        getUserStealthConfig(userId)
    );
    userStealthConfigs.set(userId, mergedStealth);
    hydratedUserConfigs.add(userId);

    const activeLoopHours = userLoopConfigs.get(userId) || 0;
    const activeRotateCount = userRotationConfigs.get(userId) || 1;

    const existingQueue = userQueues.get(userId);
    if (existingQueue && existingQueue.isRunning) {
        existingQueue.loopHours = activeLoopHours;
        existingQueue.rotateCount = activeRotateCount;
        existingQueue.stealth = mergedStealth;
        await persistQueueState(userId, {
            is_running: true,
            loop_hours: activeLoopHours,
            rotate_count: activeRotateCount,
            stealth_config: mergedStealth,
            username: runUname
        });
        return res.json({ success: true, message: 'ระบบกำลังทำงานอยู่ในขณะนี้ (อัปเดตการตั้งค่าความเนียนแล้ว)' });
    }

    try {
        const account = await getActiveTelegramAccount(userId);

        if (!account) return res.status(400).json({ success: false, message: 'ไม่พบบัญชี Telegram' });

        let queueState = null;
        let isResuming = false;

        if (!forceRestart && existingQueue && existingQueue.targets && existingQueue.targets.length > 0) {
            queueState = existingQueue;
            queueState.isRunning = true;
            queueState.isWaitingNextLoop = false;
            queueState.isOnBreak = false;
            queueState.nextRunAt = null;
            queueState.loopHours = activeLoopHours;
            queueState.rotateCount = activeRotateCount;
            queueState.stealth = mergedStealth;
            queueState.username = runUname;
            queueState.autoResumed = false;
            isResuming = true;
        } else {
            const { data: allSelectedGroups, error: groupErr } = await supabase
                .from('groups')
                .select('*')
                .eq('user_id', userId)
                .eq('is_selected', true)
                .order('group_name', { ascending: true });

            if (groupErr) throw groupErr;

            if (!allSelectedGroups || allSelectedGroups.length === 0) {
                return res.status(400).json({ success: false, message: 'กรุณาติ๊กเลือกกลุ่มที่ต้องการส่งอย่างน้อย 1 กลุ่มก่อนกด RUN' });
            }

            let pendingGroups = forceRestart
                ? allSelectedGroups
                : allSelectedGroups.filter(g => !g.last_sent_at);

            if (pendingGroups.length === 0) {
                await supabase
                    .from('groups')
                    .update({ last_sent_at: null })
                    .eq('user_id', userId)
                    .eq('is_selected', true);
                pendingGroups = allSelectedGroups;
            } else if (pendingGroups.length < allSelectedGroups.length) {
                isResuming = true;
            }

            // สุ่มสลับลำดับกลุ่มเพื่อไม่ให้ยิงเรียง A-Z ซ้ำแพตเทิร์นเดิม
            const orderedTargets = mergedStealth.shuffleGroups ? shuffleArray(pendingGroups) : [...pendingGroups];
            const alreadyDone = allSelectedGroups.length - pendingGroups.length;

            queueState = {
                isRunning: true,
                targets: orderedTargets,
                total: allSelectedGroups.length,
                sent: alreadyDone,
                failed: 0,
                currentGroup: '-',
                nextDelay: 0,
                nextRunAt: null,
                loopHours: activeLoopHours,
                rotateCount: activeRotateCount,
                stealth: mergedStealth,
                isWaitingNextLoop: false,
                isOnBreak: false,
                cycleCount: 1,
                username: runUname,
                autoResumed: false
            };
            userQueues.set(userId, queueState);
        }

        // บันทึกสถานะคิวลง Supabase เพื่อป้องกันคิวหลุดเมื่อเซิร์ฟเวอร์รีสตาร์ท
        await persistQueueState(userId, {
            is_running: true,
            loop_hours: activeLoopHours,
            rotate_count: activeRotateCount,
            stealth_config: mergedStealth,
            cycle_count: queueState.cycleCount || 1,
            is_waiting_next_loop: false,
            next_run_at: null,
            username: runUname
        });

        const activeProfile = HUMAN_PROFILES[mergedStealth.humanMode] || HUMAN_PROFILES.stealth;
        pushAdminNotification(
            'เริ่มรันคิวยิงโพสต์',
            `ผู้ใช้ ${runUname} เริ่มส่ง ${queueState.targets.length} กลุ่ม (${activeProfile.label})`
        );

        launchQueueWorker(userId, queueState, runUname);

        const rotNote = activeRotateCount > 1 ? ` • สุ่มสลับ ${activeRotateCount} โพสต์ล่าสุด` : '';
        const loopNote = activeLoopHours > 0 ? ` • วนซ้ำทุก ~${activeLoopHours} ชม.` : '';
        const stealthNote = ` • ${activeProfile.label}`;
        const msgText = isResuming
            ? `ดำเนินการส่งต่อจากงานที่ค้างไว้ (เหลืออีก ${queueState.targets.length} จาก ${queueState.total} กลุ่ม)${stealthNote}${rotNote}${loopNote}`
            : `เริ่มต้นคิวยิงโพสต์แบบเนียนเฉพาะ ${queueState.targets.length} กลุ่มที่เลือกเรียบร้อย${stealthNote}${rotNote}${loopNote}`;

        return res.json({ success: true, message: msgText });
    } catch (err) {
        return res.status(500).json({ success: false, message: err.message });
    }
});

app.post('/api/stop', authenticateUser, async (req, res) => {
    const userId = req.user.id;
    const queue = userQueues.get(userId);

    if (queue) {
        queue.isRunning = false;
        queue.isWaitingNextLoop = false;
        queue.nextRunAt = null;
        queue.currentGroup = queue.targets.length > 0
            ? `- หยุดชั่วคราว (ค้างส่งอีก ${queue.targets.length} กลุ่ม) -`
            : '- หยุดระบบ Auto-Loop เรียบร้อย -';
        queue.nextDelay = 0;
    }

    await markQueueStoppedInDB(userId);

    return res.json({
        success: true,
        message: queue && queue.targets.length > 0
            ? `หยุดการทำงานชั่วคราว (ค้างอีก ${queue.targets.length} กลุ่ม กด RUN เพื่อส่งต่อได้ทันที)`
            : 'สั่งหยุดการทำงานและยกเลิกรอบ Auto-Loop เรียบร้อย'
    });
});

// ================= STARTER GROUPS DIRECTORY & SAFE AUTO-JOIN =================

const memStarterGroups = []; // Fallback cache / synced from starter_groups table
const userAutoJoinJobs = new Map(); // userId -> live auto-join state
let starterTableReady = true;
let starterTableRetryAfter = 0;
let starterTableWarned = false;

function canUseStarterTable() {
    if (starterTableReady) return true;
    if (Date.now() >= starterTableRetryAfter) {
        starterTableReady = true;
        return true;
    }
    return false;
}

function handleStarterTableError(err, ctx) {
    const msg = String((err && err.message) || '');
    if (msg.includes('starter_groups') && (msg.includes('does not exist') || msg.includes('schema cache'))) {
        starterTableReady = false;
        starterTableRetryAfter = Date.now() + 60 * 1000;
        if (!starterTableWarned) {
            starterTableWarned = true;
            console.warn('⚠️ ยังไม่พบตาราง starter_groups ใน Supabase — ระบบจะเก็บคลังกลุ่มชั่วคราวใน RAM จนกว่าจะรัน SQL');
        }
        return true;
    }
    if (msg) console.error(`${ctx} error:`, msg);
    return false;
}

function parseTelegramInvite(rawInput) {
    let s = String(rawInput || '').trim();
    if (!s) return null;

    // ตัดอักขระครอบหรือเครื่องหมายวรรคตอนหัว-ท้ายที่ติดมาตอนก๊อปวาง
    s = s.replace(/^[<(\["'`\s]+|[>)\]"'`,.;!\s]+$/g, '');
    if (!s) return null;

    // รองรับ @username
    if (/^@[a-zA-Z][a-zA-Z0-9_]{3,64}$/.test(s)) {
        const uname = s.slice(1);
        return { type: 'username', username: uname, normalized: `https://t.me/${uname}` };
    }

    // ถ้ามี URL แทรกอยู่ในข้อความ ให้ดึงเฉพาะส่วน URL Telegram ออกมา
    const urlExtract = s.match(/(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\/[^\s"'<>)\]]+/i);
    if (urlExtract) {
        s = urlExtract[0];
    }

    s = s.replace(/\s+/g, '');
    s = s.replace(/^http:\/\//i, 'https://');
    s = s.replace(/^https:\/\/www\./i, 'https://');
    if (/^(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\//i.test(s)) {
        s = 'https://' + s.replace(/^www\./i, '');
    }

    // ตัด query string (?...) และ fragment (#...) ออก
    s = s.split('?')[0].split('#')[0].replace(/\/+$/, '');

    // ลิงก์เชิญส่วนตัว: t.me/+HASH หรือ t.me/joinchat/HASH
    let m = s.match(/^https:\/\/(?:t\.me|telegram\.me|telegram\.dog)\/(?:\+|joinchat\/)([a-zA-Z0-9_=-]{8,64})$/i);
    if (m) {
        return { type: 'invite', hash: m[1], normalized: `https://t.me/+${m[1]}` };
    }

    // ลิงก์สาธารณะ: t.me/username หรือ t.me/username/123 (ลิงก์โพสต์ในกลุ่ม)
    m = s.match(/^https:\/\/(?:t\.me|telegram\.me|telegram\.dog)\/([a-zA-Z][a-zA-Z0-9_]{3,64})(?:\/\d+)?$/i);
    if (m) {
        const uname = m[1];
        if (['joinchat', 'addlist', 'c', 's', 'share', 'iv', 'proxy', 'socks', 'addstickers', 'addemoji', 'bg', 'boost'].includes(uname.toLowerCase())) {
            return null;
        }
        return { type: 'username', username: uname, normalized: `https://t.me/${uname}` };
    }

    return null;
}

function parseCustomInviteLines(rawText) {
    const lines = String(rawText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const items = [];
    const seen = new Set();

    for (const line of lines) {
        const parts = line.split('|').map(p => p.trim());
        let rawLink = '';
        let customTitle = '';

        if (parts.length === 1) {
            rawLink = parts[0];
        } else if (parseTelegramInvite(parts[0])) {
            rawLink = parts[0];
            customTitle = parts[1] || '';
        } else {
            customTitle = parts[0] || '';
            rawLink = parts[1] || '';
        }

        const parsed = parseTelegramInvite(rawLink);
        if (!parsed) continue;
        const key = parsed.normalized.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);

        items.push({
            id: `custom_${items.length + 1}`,
            title: (customTitle || (parsed.type === 'username' ? `@${parsed.username}` : `กลุ่มลิงก์เชิญ (${parsed.hash.slice(0, 6)}…)`)).slice(0, 120),
            invite_link: parsed.normalized,
            category: 'ลิงก์ของฉัน'
        });
    }
    return items;
}

async function loadStarterGroupsList() {
    if (canUseStarterTable()) {
        try {
            const { data, error } = await supabase
                .from('starter_groups')
                .select('*')
                .order('created_at', { ascending: false })
                .limit(2000);
            if (error) {
                handleStarterTableError(error, 'loadStarterGroupsList');
            } else if (Array.isArray(data)) {
                starterTableReady = true;
                memStarterGroups.length = 0;
                for (const row of data) memStarterGroups.push(row);
            }
        } catch (e) {}
    }
    return [...memStarterGroups];
}

function getAutoJoinStatusPayload(userId) {
    const job = userAutoJoinJobs.get(userId);
    if (!job) {
        return {
            isRunning: false,
            joined: 0,
            requested: 0,
            alreadyJoined: 0,
            failed: 0,
            remaining: 0,
            total: 0,
            currentGroup: '-',
            nextDelay: 0,
            speedMode: 'safe',
            accountPhone: null,
            recentResults: []
        };
    }
    return {
        isRunning: Boolean(job.isRunning),
        joined: job.joined || 0,
        requested: job.requested || 0,
        alreadyJoined: job.alreadyJoined || 0,
        failed: job.failed || 0,
        remaining: Array.isArray(job.targets) ? job.targets.length : 0,
        total: job.total || 0,
        currentGroup: job.currentGroup || '-',
        nextDelay: job.nextDelay || 0,
        speedMode: job.speedMode || 'safe',
        accountPhone: job.accountPhone || null,
        recentResults: Array.isArray(job.recentResults) ? job.recentResults.slice(0, 25) : []
    };
}

function pushAutoJoinResult(jobState, entry) {
    if (!Array.isArray(jobState.recentResults)) jobState.recentResults = [];
    jobState.recentResults.unshift({
        title: String(entry.title || '-').slice(0, 90),
        status: entry.status || 'info', // 'joined' | 'requested' | 'already' | 'failed'
        note: String(entry.note || '').slice(0, 140),
        time: new Date().toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    });
    if (jobState.recentResults.length > 30) {
        jobState.recentResults.length = 30;
    }
}

function extractChatFromJoinResult(result, fallbackTitle) {
    try {
        const chats = (result && Array.isArray(result.chats)) ? result.chats : [];
        const chat = chats[0];
        if (!chat || !chat.id) return null;
        let rawId = String(chat.id);
        const cls = chat.className || '';
        const isBroadcast = Boolean(chat.broadcast === true && !chat.megagroup);
        const canSend = !(chat.defaultBannedRights && chat.defaultBannedRights.sendMessages);

        // รูปแบบ ID ของ Telethon / GramJS Dialog: Channel/Supergroup จะนำหน้าด้วย -100, Basic Chat นำหน้าด้วย -
        if (cls === 'Channel' || cls === 'ChannelForbidden') {
            if (!rawId.startsWith('-100')) rawId = `-100${rawId.replace(/^-/, '')}`;
        } else if (cls === 'Chat' || cls === 'ChatForbidden') {
            if (!rawId.startsWith('-')) rawId = `-${rawId}`;
        }
        return {
            group_id: rawId,
            group_name: chat.title || fallbackTitle || 'กลุ่มไม่มีชื่อ',
            isBroadcast,
            canSend
        };
    } catch (e) {
        return null;
    }
}

function formatAutoJoinErrorThai(errMsg) {
    const msg = String(errMsg || '');
    const upper = msg.toUpperCase();
    if (upper.includes('INVITE_HASH_EXPIRED')) return 'ลิงก์เชิญหมดอายุแล้ว';
    if (upper.includes('INVITE_HASH_INVALID') || upper.includes('INVITE_HASH_EMPTY')) return 'ลิงก์เชิญไม่ถูกต้องหรือถูกยกเลิกแล้ว';
    if (upper.includes('USER_CHANNELS_TOO_MUCH') || upper.includes('CHANNELS_TOO_MUCH')) return 'บัญชีนี้เข้ากลุ่มครบขีดจำกัดสูงสุดของ Telegram แล้ว';
    if (upper.includes('USERNAME_NOT_OCCUPIED') || upper.includes('USERNAME_INVALID')) return 'ไม่พบชื่อกลุ่มนี้บน Telegram';
    if (upper.includes('USER_BANNED_IN_CHANNEL') || upper.includes('CHANNEL_PRIVATE')) return 'บัญชีถูกจำกัดสิทธิ์หรือถูกแบนในกลุ่มนี้';
    if (upper.includes('USERS_TOO_MUCH')) return 'กลุ่มนี้สมาชิกเต็มแล้ว ไม่สามารถเข้าเพิ่มได้';
    if (upper.includes('INVITE_REQUEST_SENT')) return 'ส่งคำขอเข้ากลุ่มแล้ว (รอแอดมินกลุ่มอนุมัติ)';
    if (upper.includes('AUTH_KEY_UNREGISTERED') || upper.includes('SESSION_REVOKED') || upper.includes('USER_DEACTIVATED')) return 'เซสชัน Telegram หลุด กรุณาเชื่อมต่อ OTP ใหม่';
    if (upper.includes('PEER_ID_INVALID') || upper.includes('CHANNEL_INVALID')) return 'ลิงก์ไม่ใช่กลุ่มสาธารณะที่เปิดให้เข้าร่วมได้';
    return msg || 'เข้ากลุ่มไม่สำเร็จ';
}

app.get('/api/starter-groups', authenticateUser, async (req, res) => {
    try {
        const [groups, activeAcc] = await Promise.all([
            loadStarterGroupsList(),
            getActiveTelegramAccount(req.user.id).catch(() => null)
        ]);
        const categories = [...new Set(groups.map(g => (g.category || 'ทั่วไป').trim()).filter(Boolean))];
        return res.json({
            success: true,
            tableReady: starterTableReady,
            totalCount: groups.length,
            categories,
            groups,
            activeAccount: activeAcc ? { phone: activeAcc.phone, first_name: activeAcc.first_name || 'Telegram User' } : null,
            autoJoinStatus: getAutoJoinStatusPayload(req.user.id)
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/starter-groups/auto-join/status', authenticateUser, (req, res) => {
    return res.json({
        success: true,
        status: getAutoJoinStatusPayload(req.user.id)
    });
});

app.post('/api/admin/starter-groups', authenticateUser, requireAdmin, async (req, res) => {
    const { bulkText, defaultCategory, title, invite_link, category, member_hint } = req.body || {};
    const adminName = (req.user.email || '').split('@')[0];
    const fallbackCat = String(defaultCategory || category || 'ทั่วไป').trim() || 'ทั่วไป';
    const parsedItems = [];

    if (typeof bulkText === 'string' && bulkText.trim()) {
        const lines = bulkText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        for (const line of lines) {
            const parts = line.split('|').map(p => p.trim());
            let rawLink = '';
            let gTitle = '';
            let gCat = fallbackCat;
            let gMembers = '';

            if (parts.length === 1) {
                rawLink = parts[0];
            } else {
                // ตรวจว่าคอลัมน์ไหนเป็นลิงก์ Telegram
                if (parseTelegramInvite(parts[0])) {
                    rawLink = parts[0];
                    gTitle = parts[1] || '';
                    gCat = parts[2] || fallbackCat;
                    gMembers = parts[3] || '';
                } else {
                    gTitle = parts[0] || '';
                    rawLink = parts[1] || '';
                    gCat = parts[2] || fallbackCat;
                    gMembers = parts[3] || '';
                }
            }

            const parsed = parseTelegramInvite(rawLink);
            if (!parsed) continue;

            const finalTitle = gTitle || (parsed.type === 'username' ? `@${parsed.username}` : `กลุ่มเชิญ (${parsed.hash.slice(0, 6)}…)`);
            parsedItems.push({
                title: finalTitle.slice(0, 120),
                invite_link: parsed.normalized,
                category: (gCat || fallbackCat).slice(0, 50),
                member_hint: (gMembers || '').slice(0, 40),
                created_by: adminName
            });
        }
    } else if (invite_link) {
        const parsed = parseTelegramInvite(invite_link);
        if (!parsed) {
            return res.status(400).json({ success: false, error: 'รูปแบบลิงก์ Telegram ไม่ถูกต้อง (ต้องเป็น https://t.me/..., https://t.me/+... หรือ @username)' });
        }
        parsedItems.push({
            title: String(title || (parsed.type === 'username' ? `@${parsed.username}` : `กลุ่มเชิญ (${parsed.hash.slice(0, 6)}…)`)).trim().slice(0, 120),
            invite_link: parsed.normalized,
            category: fallbackCat.slice(0, 50),
            member_hint: String(member_hint || '').trim().slice(0, 40),
            created_by: adminName
        });
    }

    if (parsedItems.length === 0) {
        return res.status(400).json({
            success: false,
            error: 'ไม่พบลิงก์กลุ่ม Telegram ที่ถูกต้อง (ตัวอย่าง: ชื่อกลุ่ม | https://t.me/groupname | ซื้อขาย หรือวางลิงก์ https://t.me/... บรรทัดละ 1 ลิงก์)'
        });
    }

    // ลบลิงก์ซ้ำภายในชุดเดียวกัน
    const uniqueByLink = new Map();
    for (const item of parsedItems) {
        uniqueByLink.set(item.invite_link.toLowerCase(), item);
    }
    const cleanBatch = Array.from(uniqueByLink.values());

    try {
        if (canUseStarterTable()) {
            const { error } = await supabase
                .from('starter_groups')
                .upsert(cleanBatch, { onConflict: 'invite_link' });
            if (error && !handleStarterTableError(error, 'insert starter_groups')) {
                throw error;
            }
        }

        if (!starterTableReady) {
            for (const item of cleanBatch) {
                const idx = memStarterGroups.findIndex(x => x.invite_link.toLowerCase() === item.invite_link.toLowerCase());
                const row = { id: crypto.randomUUID(), ...item, created_at: new Date().toISOString() };
                if (idx >= 0) memStarterGroups[idx] = { ...memStarterGroups[idx], ...item };
                else memStarterGroups.unshift(row);
            }
        } else {
            await loadStarterGroupsList();
        }

        return res.json({
            success: true,
            addedCount: cleanBatch.length,
            message: `✅ เพิ่มกลุ่มเข้าคลังเริ่มต้นเรียบร้อย ${cleanBatch.length} กลุ่ม`
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/admin/starter-groups/:id', authenticateUser, requireAdmin, async (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!id) return res.status(400).json({ success: false, error: 'ไม่พบรหัสกลุ่มที่ต้องการลบ' });

    try {
        if (canUseStarterTable()) {
            const { error } = await supabase.from('starter_groups').delete().eq('id', id);
            if (error && !handleStarterTableError(error, 'delete starter_groups')) {
                throw error;
            }
        }
        const idx = memStarterGroups.findIndex(g => String(g.id) === id);
        if (idx >= 0) memStarterGroups.splice(idx, 1);

        return res.json({ success: true, message: '🗑️ ลบกลุ่มออกจากคลังเริ่มต้นเรียบร้อยแล้ว' });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

let adminStarterCheckJob = null;

async function deleteStarterGroupsByIds(rawIds) {
    const ids = [...new Set((Array.isArray(rawIds) ? rawIds : []).map(x => String(x || '').trim()).filter(Boolean))];
    if (ids.length === 0) return 0;

    if (canUseStarterTable()) {
        for (let i = 0; i < ids.length; i += 200) {
            const chunk = ids.slice(i, i + 200);
            const { error } = await supabase.from('starter_groups').delete().in('id', chunk);
            if (error && !handleStarterTableError(error, 'bulk delete starter_groups')) {
                throw error;
            }
        }
    }

    const idSet = new Set(ids);
    for (let i = memStarterGroups.length - 1; i >= 0; i--) {
        if (idSet.has(String(memStarterGroups[i].id))) {
            memStarterGroups.splice(i, 1);
        }
    }

    if (adminStarterCheckJob && Array.isArray(adminStarterCheckJob.invalidItems)) {
        adminStarterCheckJob.invalidItems = adminStarterCheckJob.invalidItems.filter(it => !idSet.has(String(it.id)));
    }

    return ids.length;
}

function getAdminStarterCheckPayload() {
    if (!adminStarterCheckJob) {
        return {
            isRunning: false,
            mode: 'live',
            autoDelete: false,
            checked: 0,
            total: 0,
            validCount: 0,
            invalidCount: 0,
            deletedCount: 0,
            currentTitle: '-',
            summaryMessage: '',
            invalidItems: [],
            startedAt: null,
            finishedAt: null
        };
    }
    return {
        isRunning: Boolean(adminStarterCheckJob.isRunning),
        mode: adminStarterCheckJob.mode || 'live',
        autoDelete: Boolean(adminStarterCheckJob.autoDelete),
        checked: adminStarterCheckJob.checked || 0,
        total: adminStarterCheckJob.total || 0,
        validCount: adminStarterCheckJob.validCount || 0,
        invalidCount: adminStarterCheckJob.invalidCount || 0,
        deletedCount: adminStarterCheckJob.deletedCount || 0,
        currentTitle: adminStarterCheckJob.currentTitle || '-',
        summaryMessage: adminStarterCheckJob.summaryMessage || '',
        invalidItems: Array.isArray(adminStarterCheckJob.invalidItems) ? adminStarterCheckJob.invalidItems : [],
        startedAt: adminStarterCheckJob.startedAt || null,
        finishedAt: adminStarterCheckJob.finishedAt || null
    };
}

app.post('/api/admin/starter-groups/bulk-delete', authenticateUser, requireAdmin, async (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    if (ids.length === 0) {
        return res.status(400).json({ success: false, error: 'ไม่พบรายการกลุ่มที่ต้องการลบ' });
    }
    try {
        const deleted = await deleteStarterGroupsByIds(ids);
        if (adminStarterCheckJob) {
            adminStarterCheckJob.deletedCount = (adminStarterCheckJob.deletedCount || 0) + deleted;
        }
        pushAdminNotification('🧹 ลบลิงก์เสียออกจากคลังเริ่มต้น', `แอดมินลบลิงก์ที่หมดอายุ/ไม่ถูกต้องออก ${deleted} กลุ่ม`);
        return res.json({
            success: true,
            deletedCount: deleted,
            message: `🗑️ ลบลิงก์กลุ่มที่หมดอายุ/ไม่ถูกต้องออกเรียบร้อยแล้ว ${deleted} กลุ่ม`
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/admin/starter-groups/check/status', authenticateUser, requireAdmin, (req, res) => {
    return res.json({
        success: true,
        status: getAdminStarterCheckPayload()
    });
});

app.post('/api/admin/starter-groups/check/stop', authenticateUser, requireAdmin, (req, res) => {
    if (adminStarterCheckJob && adminStarterCheckJob.isRunning) {
        adminStarterCheckJob.isRunning = false;
        adminStarterCheckJob.currentTitle = '- หยุดการตรวจสอบตามคำสั่งแอดมิน -';
        adminStarterCheckJob.finishedAt = new Date().toISOString();
    }
    return res.json({
        success: true,
        message: '⏹ สั่งหยุดการตรวจสอบลิงก์คลังกลุ่มเริ่มต้นเรียบร้อยแล้ว',
        status: getAdminStarterCheckPayload()
    });
});

app.post('/api/admin/starter-groups/check/start', authenticateUser, requireAdmin, async (req, res) => {
    if (adminStarterCheckJob && adminStarterCheckJob.isRunning) {
        return res.status(400).json({
            success: false,
            error: 'ระบบกำลังตรวจสอบลิงก์คลังกลุ่มเริ่มต้นอยู่แล้ว กรุณารอให้เสร็จหรือกดหยุดก่อน'
        });
    }

    const autoDelete = Boolean(req.body && req.body.autoDelete);
    const adminUserId = req.user.id;

    try {
        const groups = await loadStarterGroupsList();
        if (!groups || groups.length === 0) {
            return res.status(400).json({
                success: false,
                error: 'ยังไม่มีกลุ่มในคลังเริ่มต้นสำหรับตรวจสอบ'
            });
        }

        const adminAccount = await getActiveTelegramAccount(adminUserId).catch(() => null);
        const mode = (adminAccount && adminAccount.session_string) ? 'live' : 'format_only';

        const job = {
            isRunning: true,
            mode,
            autoDelete,
            checked: 0,
            total: groups.length,
            validCount: 0,
            invalidCount: 0,
            deletedCount: 0,
            currentTitle: mode === 'live'
                ? `กำลังเชื่อมต่อบัญชีแอดมิน (${adminAccount.phone}) เพื่อตรวจสอบลิงก์จริงบน Telegram...`
                : 'กำลังตรวจสอบรูปแบบลิงก์ทั้งหมด (โหมดตรวจรูปแบบเท่านั้น)...',
            summaryMessage: '',
            invalidItems: [],
            startedAt: new Date().toISOString(),
            finishedAt: null
        };
        adminStarterCheckJob = job;

        // รันตรวจสอบเบื้องหลังเพื่อไม่ให้ HTTP Request หมดเวลาบน Render
        (async () => {
            let client = null;
            let liveApiCalls = 0;

            try {
                if (mode === 'live') {
                    client = new TelegramClient(
                        new StringSession(adminAccount.session_string),
                        TELEGRAM_API_ID,
                        TELEGRAM_API_HASH,
                        { connectionRetries: 5 }
                    );
                    await client.connect();
                }

                for (let idx = 0; idx < groups.length; idx++) {
                    if (!job.isRunning || isServerShuttingDown) break;
                    const g = groups[idx];
                    const title = g.title || g.invite_link || 'กลุ่มไม่มีชื่อ';
                    job.currentTitle = `[${idx + 1}/${groups.length}] กำลังตรวจ: ${title}`;

                    const parsed = parseTelegramInvite(g.invite_link);
                    let isInvalid = false;
                    let invalidReason = '';
                    let usedLiveCall = false;

                    if (!parsed) {
                        isInvalid = true;
                        invalidReason = 'รูปแบบลิงก์ Telegram ไม่ถูกต้อง';
                    } else if (client) {
                        usedLiveCall = true;
                        liveApiCalls++;

                        try {
                            if (parsed.type === 'invite') {
                                const inv = await client.invoke(new Api.messages.CheckChatInvite({ hash: parsed.hash }));
                                const invCls = (inv && inv.className) || '';
                                if (invCls === 'ChatInviteAlready' && inv.chat) {
                                    const info = extractChatFromJoinResult({ chats: [inv.chat] }, title);
                                    if (info && info.isBroadcast) {
                                        isInvalid = true;
                                        invalidReason = 'เป็นช่องประกาศ (Channel) ไม่ใช่กลุ่มที่โพสต์ได้';
                                    } else if (info && !info.canSend) {
                                        isInvalid = true;
                                        invalidReason = 'กลุ่มปิดสิทธิ์ส่งข้อความ';
                                    }
                                } else if ((invCls === 'ChatInvite' || invCls === 'ChatInvitePeek') && inv.broadcast === true && !inv.megagroup) {
                                    isInvalid = true;
                                    invalidReason = 'เป็นช่องประกาศ (Channel) ไม่ใช่กลุ่มที่โพสต์ได้';
                                }
                            } else {
                                const entity = await client.getEntity(parsed.username);
                                const cls = (entity && entity.className) || '';
                                if (cls === 'User' || cls === 'UserEmpty') {
                                    isInvalid = true;
                                    invalidReason = 'เป็นบัญชีผู้ใช้หรือบอท ไม่ใช่กลุ่ม';
                                } else if (cls === 'Channel' && entity.broadcast === true && !entity.megagroup) {
                                    isInvalid = true;
                                    invalidReason = 'เป็นช่องประกาศ (Channel) ไม่ใช่กลุ่มที่โพสต์ได้';
                                } else if (entity && entity.defaultBannedRights && entity.defaultBannedRights.sendMessages) {
                                    isInvalid = true;
                                    invalidReason = 'กลุ่มปิดสิทธิ์ส่งข้อความ';
                                }
                            }
                        } catch (chkErr) {
                            const msg = String(chkErr.message || chkErr.errorMessage || '');
                            const upper = msg.toUpperCase();
                            const floodSec = parseFloodWaitSeconds(chkErr);

                            if (floodSec !== null) {
                                if (floodSec <= 120) {
                                    const cool = floodSec + randInt(5, 12);
                                    job.currentTitle = `🛡️ ติด FloodWait (${floodSec} วิ) • พักคูลดาวน์ ${cool} วิ แล้วตรวจต่อ...`;
                                    for (let s = cool; s > 0; s--) {
                                        if (!job.isRunning || isServerShuttingDown) break;
                                        await new Promise(r => setTimeout(r, 1000));
                                    }
                                    if (!job.isRunning || isServerShuttingDown) break;
                                    idx--; // ตรวจรายการเดิมซ้ำหลังหาย FloodWait
                                    continue;
                                } else {
                                    job.isRunning = false;
                                    job.summaryMessage = `⚠️ หยุดตรวจชั่วคราวที่กลุ่ม ${idx + 1}/${groups.length} เนื่องจากติด FloodWait ${Math.ceil(floodSec / 60)} นาที (สามารถกดลบลิงก์เสียที่พบไปแล้วได้ทันที)`;
                                    break;
                                }
                            } else if (
                                upper.includes('AUTH_KEY_UNREGISTERED') ||
                                upper.includes('SESSION_REVOKED') ||
                                upper.includes('USER_DEACTIVATED')
                            ) {
                                job.isRunning = false;
                                job.summaryMessage = '❌ เซสชัน Telegram ของแอดมินหลุด กรุณาเชื่อมต่อ OTP ใหม่ก่อนตรวจลิงก์สด';
                                break;
                            } else if (
                                upper.includes('INVITE_HASH_EXPIRED') ||
                                upper.includes('INVITE_HASH_INVALID') ||
                                upper.includes('INVITE_HASH_EMPTY') ||
                                upper.includes('USERNAME_NOT_OCCUPIED') ||
                                upper.includes('USERNAME_INVALID') ||
                                upper.includes('CHANNEL_INVALID') ||
                                upper.includes('PEER_ID_INVALID') ||
                                upper.includes('CHANNEL_PRIVATE') ||
                                upper.includes('CHAT_ID_INVALID') ||
                                upper.includes('NO USER HAS')
                            ) {
                                isInvalid = true;
                                invalidReason = formatAutoJoinErrorThai(msg);
                            } else {
                                // Error ชั่วคราวอื่นๆ ไม่ลบมั่ว แค่ข้ามไปตรวจต่อ
                                console.warn(`Starter check transient error (${title}):`, msg);
                            }
                        }
                    }

                    job.checked++;

                    if (isInvalid) {
                        job.invalidCount++;
                        if (autoDelete) {
                            try {
                                await deleteStarterGroupsByIds([g.id]);
                                job.deletedCount++;
                            } catch (delErr) {
                                console.error('Auto-delete starter group error:', delErr.message);
                                job.invalidItems.push({
                                    id: String(g.id),
                                    title,
                                    invite_link: g.invite_link,
                                    category: g.category || 'ทั่วไป',
                                    reason: invalidReason
                                });
                            }
                        } else {
                            job.invalidItems.push({
                                id: String(g.id),
                                title,
                                invite_link: g.invite_link,
                                category: g.category || 'ทั่วไป',
                                reason: invalidReason
                            });
                        }
                    } else {
                        job.validCount++;
                    }

                    // หน่วงเวลาสั้นๆ ระหว่างเรียก Telegram API เพื่อไม่ให้ติด FloodWait
                    if (usedLiveCall && idx < groups.length - 1 && job.isRunning && !isServerShuttingDown) {
                        const waitMs = (liveApiCalls % 25 === 0) ? randInt(8000, 12000) : randInt(1200, 2200);
                        if (liveApiCalls % 25 === 0) {
                            job.currentTitle = `☕ พักเบรกสั้น ${Math.round(waitMs / 1000)} วิ ป้องกัน FloodWait (ตรวจแล้ว ${job.checked}/${job.total})`;
                        }
                        let waited = 0;
                        while (waited < waitMs && job.isRunning && !isServerShuttingDown) {
                            const chunk = Math.min(400, waitMs - waited);
                            await new Promise(r => setTimeout(r, chunk));
                            waited += chunk;
                        }
                    }
                }
            } catch (err) {
                console.error('Admin starter check fatal error:', err.message);
                job.summaryMessage = `❌ เกิดข้อผิดพลาดระหว่างตรวจสอบ: ${err.message}`;
            } finally {
                if (client) {
                    await client.disconnect().catch(() => {});
                }
                const stoppedEarly = !job.isRunning && job.checked < job.total;
                job.isRunning = false;
                job.finishedAt = new Date().toISOString();

                if (!job.summaryMessage) {
                    const modeNote = mode === 'format_only'
                        ? ' (ตรวจเฉพาะรูปแบบลิงก์ เนื่องจากแอดมินยังไม่ได้ผูกบัญชี Telegram — ผูกเบอร์แอดมินเพื่อตรวจลิงก์หมดอายุจริงบน Telegram)'
                        : '';
                    const delNote = job.deletedCount > 0 ? ` • ลบออกอัตโนมัติแล้ว ${job.deletedCount} กลุ่ม` : '';
                    job.summaryMessage = `${stoppedEarly ? '⏹ หยุดตรวจแล้ว' : '✅ ตรวจสอบครบแล้ว'} ${job.checked}/${job.total} กลุ่ม — ใช้ได้ ${job.validCount} • เสีย/หมดอายุ ${job.invalidCount}${delNote}${modeNote}`;
                }
                job.currentTitle = job.summaryMessage;
            }
        })();

        return res.json({
            success: true,
            mode,
            message: mode === 'live'
                ? `🔎 เริ่มตรวจสอบลิงก์จริงบน Telegram ทั้งหมด ${groups.length} กลุ่มแล้ว${autoDelete ? ' (เปิดโหมดลบลิงก์เสียอัตโนมัติ)' : ''}`
                : `🔎 แอดมินยังไม่ได้ผูกบัญชี Telegram — เริ่มตรวจเฉพาะรูปแบบลิงก์ทั้งหมด ${groups.length} กลุ่มแล้ว`,
            status: getAdminStarterCheckPayload()
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/starter-groups/auto-join/start', authenticateUser, requireActiveLicense, async (req, res) => {
    const userId = req.user.id;
    const uname = (req.user.email || '').split('@')[0];
    const fp = getClientFingerprint(req);

    if (!req.isAdmin) {
        const ipBan = isIpBlocked(fp.ip);
        if (ipBan) {
            return res.status(403).json({
                success: false,
                error: `เครือข่าย (IP: ${fp.ip}) ถูกจำกัดสิทธิ์การใช้งาน กรุณาติดต่อผู้ดูแล @huimin168`
            });
        }
    }

    const existingJob = userAutoJoinJobs.get(userId);
    if (existingJob && existingJob.isRunning) {
        return res.status(400).json({ success: false, error: 'ระบบกำลังทยอยเข้ากลุ่มอยู่แล้ว กรุณารอให้เสร็จหรือกดหยุดก่อนครับ' });
    }

    const { groupIds, customLinksText, speedMode, autoSelectJoined } = req.body || {};
    const selectedIds = Array.isArray(groupIds) ? groupIds.map(String).filter(Boolean) : [];
    const customTargets = typeof customLinksText === 'string' && customLinksText.trim()
        ? parseCustomInviteLines(customLinksText)
        : [];

    if (selectedIds.length === 0 && customTargets.length === 0) {
        return res.status(400).json({
            success: false,
            error: 'กรุณาติ๊กเลือกกลุ่มจากคลังเริ่มต้น หรือวางลิงก์กลุ่ม Telegram อย่างน้อย 1 กลุ่มก่อนเริ่มทยอยเข้ากลุ่ม'
        });
    }

    const mode = speedMode === 'ultra_safe' ? 'ultra_safe' : 'safe';
    const shouldAutoSelect = autoSelectJoined !== false;

    try {
        const account = await getActiveTelegramAccount(userId);
        if (!account) {
            return res.status(400).json({ success: false, error: 'กรุณาเชื่อมต่อบัญชี Telegram ก่อนใช้งานระบบทยอยเข้ากลุ่มอัตโนมัติ' });
        }

        const jobAccountPhone = normalizePhoneNumber(account.phone);
        const combinedMap = new Map();

        if (selectedIds.length > 0) {
            const allStarter = await loadStarterGroupsList();
            const idSet = new Set(selectedIds);
            for (const g of allStarter) {
                if (idSet.has(String(g.id))) {
                    const p = parseTelegramInvite(g.invite_link);
                    const key = (p ? p.normalized : String(g.invite_link || g.id)).toLowerCase();
                    if (!combinedMap.has(key)) combinedMap.set(key, g);
                }
            }
        }

        for (const cg of customTargets) {
            const key = cg.invite_link.toLowerCase();
            if (!combinedMap.has(key)) combinedMap.set(key, cg);
        }

        let targets = Array.from(combinedMap.values());
        if (targets.length === 0) {
            return res.status(400).json({ success: false, error: 'ไม่พบลิงก์กลุ่ม Telegram ที่ถูกต้อง (รองรับ https://t.me/..., https://t.me/+... หรือ @username)' });
        }

        // จำกัดสูงสุด 50 กลุ่มต่อรอบเพื่อป้องกัน Telegram จำกัดสิทธิ์การเข้ากลุ่มถี่เกินไป
        const MAX_JOIN_PER_BATCH = 50;
        const truncatedCount = Math.max(0, targets.length - MAX_JOIN_PER_BATCH);
        if (targets.length > MAX_JOIN_PER_BATCH) {
            targets = targets.slice(0, MAX_JOIN_PER_BATCH);
        }

        const jobState = {
            isRunning: true,
            targets: shuffleArray(targets),
            total: targets.length,
            joined: 0,
            requested: 0,
            alreadyJoined: 0,
            failed: 0,
            currentGroup: `กำลังสแกนรายชื่อกลุ่มเดิมของบัญชี ${account.first_name || ''} (${jobAccountPhone})...`,
            nextDelay: 0,
            speedMode: mode,
            autoSelectJoined: shouldAutoSelect,
            accountPhone: jobAccountPhone,
            recentResults: []
        };
        userAutoJoinJobs.set(userId, jobState);

        pushAdminNotification('🌐 เริ่มทยอยเข้ากลุ่มอัตโนมัติ', `ผู้ใช้ ${uname} (${jobAccountPhone}) เริ่ม Safe Auto-Join จำนวน ${targets.length} กลุ่ม (${mode})`);

        // ฟังก์ชันช่วยบันทึกกลุ่มเข้าฐานข้อมูลเฉพาะเมื่อยังเป็นบัญชีเดิมและเป็นกลุ่มที่โพสต์ได้จริง
        async function safeUpsertJoinedGroup(chatInfo) {
            if (!chatInfo || !chatInfo.group_id || chatInfo.isBroadcast) return false;
            const liveAcc = await getActiveTelegramAccount(userId).catch(() => null);
            if (!liveAcc || normalizePhoneNumber(liveAcc.phone) !== jobAccountPhone) {
                jobState.isRunning = false;
                jobState.currentGroup = '- หยุดทยอยเข้ากลุ่มอัตโนมัติเนื่องจากมีการสลับบัญชี Telegram -';
                return false;
            }
            const selectFlag = Boolean(shouldAutoSelect && chatInfo.canSend);
            await supabase.from('groups').upsert({
                user_id: userId,
                group_id: chatInfo.group_id,
                group_name: chatInfo.group_name,
                is_selected: selectFlag,
                updated_at: new Date()
            }, { onConflict: 'user_id,group_id' });
            return selectFlag;
        }

        // รัน Worker เบื้องหลังแบบสุ่มเวลาเนียน + เช็กกลุ่มเดิมล่วงหน้าไม่ยิงซ้ำ
        (async () => {
            let reconnectAttempts = 0;
            let joinedBurst = 0;
            let burstLimit = mode === 'ultra_safe' ? randInt(4, 6) : randInt(6, 9);

            while (jobState.isRunning && jobState.targets.length > 0 && !isServerShuttingDown) {
                const liveAccCheck = await getActiveTelegramAccount(userId).catch(() => null);
                if (!liveAccCheck || normalizePhoneNumber(liveAccCheck.phone) !== jobAccountPhone) {
                    jobState.isRunning = false;
                    jobState.currentGroup = '- หยุดทยอยเข้ากลุ่มอัตโนมัติเนื่องจากบัญชี Telegram ถูกเปลี่ยนหรือตัดการเชื่อมต่อ -';
                    break;
                }

                const client = new TelegramClient(
                    new StringSession(account.session_string),
                    TELEGRAM_API_ID,
                    TELEGRAM_API_HASH,
                    { connectionRetries: 5 }
                );

                let shouldRetryReconnect = false;

                try {
                    await client.connect();
                    await setAccountOnlineStatus(client, true);

                    // สแกนรายชื่อกลุ่มที่บัญชีนี้อยู่แล้วล่วงหน้า 1 ครั้ง เพื่อข้ามกลุ่มที่อยู่แล้วทันทีโดยไม่ต้องยิง API Join ซ้ำ
                    const existingByUsername = new Map();
                    const existingById = new Map();
                    try {
                        const existingDialogs = await client.getDialogs({});
                        for (const d of existingDialogs) {
                            const ent = d && d.entity;
                            if (!ent || d.isUser) continue;
                            const isBroadcast = Boolean(d.isChannel && ent.broadcast === true && !ent.megagroup);
                            const canSend = !(ent.defaultBannedRights && ent.defaultBannedRights.sendMessages);
                            const info = {
                                group_id: String(d.id),
                                group_name: d.title || ent.title || 'กลุ่มไม่มีชื่อ',
                                isBroadcast,
                                canSend
                            };
                            existingById.set(info.group_id, info);
                            if (ent.username) {
                                existingByUsername.set(String(ent.username).toLowerCase(), info);
                            }
                        }
                    } catch (dlgErr) {
                        console.warn('Auto-join dialog prescan warning:', dlgErr.message);
                    }

                    while (jobState.isRunning && jobState.targets.length > 0 && !isServerShuttingDown) {
                        const target = jobState.targets.shift();
                        const parsed = parseTelegramInvite(target.invite_link);
                        if (!parsed) {
                            jobState.failed++;
                            pushAutoJoinResult(jobState, { title: target.title, status: 'failed', note: 'รูปแบบลิงก์ไม่ถูกต้อง' });
                            continue;
                        }

                        jobState.currentGroup = `กำลังตรวจสอบและเข้ากลุ่ม: ${target.title}`;
                        let didRealJoinApi = false;

                        try {
                            if (parsed.type === 'username') {
                                const unameLower = parsed.username.toLowerCase();
                                const alreadyInfo = existingByUsername.get(unameLower);

                                if (alreadyInfo) {
                                    if (alreadyInfo.isBroadcast) {
                                        jobState.failed++;
                                        pushAutoJoinResult(jobState, { title: alreadyInfo.group_name, status: 'failed', note: 'เป็นช่องประกาศ (Channel) ไม่ใช่กลุ่มที่โพสต์ได้' });
                                    } else {
                                        jobState.alreadyJoined++;
                                        const added = await safeUpsertJoinedGroup(alreadyInfo);
                                        const note = added ? 'อยู่ในกลุ่มนี้แล้ว (เพิ่มเข้ารายการยิงแล้ว)' : 'อยู่ในกลุ่มนี้แล้ว';
                                        pushAutoJoinResult(jobState, { title: alreadyInfo.group_name, status: 'already', note });
                                        await supabase.from('execution_logs').insert({
                                            user_id: userId,
                                            group_name: `AUTO-JOIN: ${alreadyInfo.group_name}`,
                                            status: 'success',
                                            message: `ℹ️ ${note}`
                                        });
                                    }
                                } else {
                                    // แก้ปัญหา GramJS: resolve entity จริงก่อนกด Join เพื่อตรวจสอบว่าเป็นกลุ่มจริง ไม่ใช่บอท/คน/ช่องประกาศ
                                    const entity = await client.getEntity(parsed.username);
                                    const cls = (entity && entity.className) || '';
                                    if (cls === 'User' || cls === 'UserEmpty') {
                                        jobState.failed++;
                                        pushAutoJoinResult(jobState, { title: target.title, status: 'failed', note: 'ลิงก์นี้เป็นบัญชีผู้ใช้หรือบอท ไม่ใช่กลุ่ม' });
                                        await supabase.from('execution_logs').insert({
                                            user_id: userId,
                                            group_name: `AUTO-JOIN: ${target.title}`,
                                            status: 'error',
                                            message: `❌ ข้าม "${target.title}": ลิงก์นี้เป็นบัญชีผู้ใช้หรือบอท ไม่ใช่กลุ่ม`
                                        });
                                    } else if (cls === 'Channel' && entity.broadcast === true && !entity.megagroup) {
                                        jobState.failed++;
                                        pushAutoJoinResult(jobState, { title: entity.title || target.title, status: 'failed', note: 'เป็นช่องประกาศ (Channel) ไม่ใช่กลุ่มที่โพสต์ได้' });
                                        await supabase.from('execution_logs').insert({
                                            user_id: userId,
                                            group_name: `AUTO-JOIN: ${entity.title || target.title}`,
                                            status: 'error',
                                            message: `❌ ข้าม "${entity.title || target.title}": เป็นช่องประกาศ (Channel) ไม่สามารถยิงโพสต์ได้`
                                        });
                                    } else {
                                        const inputPeer = await client.getInputEntity(entity);
                                        const joinRes = await client.invoke(new Api.channels.JoinChannel({ channel: inputPeer }));
                                        didRealJoinApi = true;
                                        jobState.joined++;
                                        joinedBurst++;
                                        reconnectAttempts = 0;

                                        const chatInfo = extractChatFromJoinResult(joinRes, entity.title || target.title)
                                            || extractChatFromJoinResult({ chats: [entity] }, target.title);
                                        const added = await safeUpsertJoinedGroup(chatInfo);
                                        const finalTitle = (chatInfo && chatInfo.group_name) || entity.title || target.title;
                                        const note = added
                                            ? 'เข้ากลุ่มสำเร็จ + เพิ่มเข้ารายการยิงแล้ว'
                                            : (chatInfo && !chatInfo.canSend ? 'เข้ากลุ่มสำเร็จ (ห้องปิดสิทธิ์ส่งข้อความ จึงไม่ติ๊กยิง)' : 'เข้ากลุ่มสำเร็จ');
                                        pushAutoJoinResult(jobState, { title: finalTitle, status: 'joined', note });
                                        await supabase.from('execution_logs').insert({
                                            user_id: userId,
                                            group_name: `AUTO-JOIN: ${finalTitle}`,
                                            status: 'success',
                                            message: `✅ ${note}`
                                        });
                                    }
                                }
                            } else {
                                // ลิงก์เชิญส่วนตัว (+HASH / joinchat): เช็กก่อนด้วย CheckChatInvite เพื่อจับกรณีอยู่แล้ว/ช่องประกาศได้แม่นยำ
                                const inviteInfo = await client.invoke(new Api.messages.CheckChatInvite({ hash: parsed.hash }));
                                const invCls = (inviteInfo && inviteInfo.className) || '';

                                if (invCls === 'ChatInviteAlready' && inviteInfo.chat) {
                                    const chatInfo = extractChatFromJoinResult({ chats: [inviteInfo.chat] }, target.title);
                                    if (chatInfo && chatInfo.isBroadcast) {
                                        jobState.failed++;
                                        pushAutoJoinResult(jobState, { title: chatInfo.group_name, status: 'failed', note: 'เป็นช่องประกาศ (Channel) ไม่ใช่กลุ่มที่โพสต์ได้' });
                                    } else {
                                        jobState.alreadyJoined++;
                                        const added = await safeUpsertJoinedGroup(chatInfo);
                                        const finalTitle = (chatInfo && chatInfo.group_name) || target.title;
                                        const note = added ? 'อยู่ในกลุ่มนี้แล้ว (เพิ่มเข้ารายการยิงแล้ว)' : 'อยู่ในกลุ่มนี้แล้ว';
                                        pushAutoJoinResult(jobState, { title: finalTitle, status: 'already', note });
                                        await supabase.from('execution_logs').insert({
                                            user_id: userId,
                                            group_name: `AUTO-JOIN: ${finalTitle}`,
                                            status: 'success',
                                            message: `ℹ️ ${note}`
                                        });
                                    }
                                } else if ((invCls === 'ChatInvite' || invCls === 'ChatInvitePeek') && inviteInfo.broadcast === true && !inviteInfo.megagroup && !inviteInfo.channel) {
                                    jobState.failed++;
                                    pushAutoJoinResult(jobState, { title: inviteInfo.title || target.title, status: 'failed', note: 'เป็นช่องประกาศ (Channel) ไม่ใช่กลุ่มที่โพสต์ได้' });
                                } else if ((invCls === 'ChatInvite') && inviteInfo.broadcast === true && !inviteInfo.megagroup) {
                                    jobState.failed++;
                                    pushAutoJoinResult(jobState, { title: inviteInfo.title || target.title, status: 'failed', note: 'เป็นช่องประกาศ (Channel) ไม่ใช่กลุ่มที่โพสต์ได้' });
                                } else {
                                    const joinRes = await client.invoke(new Api.messages.ImportChatInvite({ hash: parsed.hash }));
                                    didRealJoinApi = true;
                                    jobState.joined++;
                                    joinedBurst++;
                                    reconnectAttempts = 0;

                                    const chatInfo = extractChatFromJoinResult(joinRes, (inviteInfo && inviteInfo.title) || target.title);
                                    const added = await safeUpsertJoinedGroup(chatInfo);
                                    const finalTitle = (chatInfo && chatInfo.group_name) || (inviteInfo && inviteInfo.title) || target.title;
                                    const note = added
                                        ? 'เข้ากลุ่มสำเร็จ + เพิ่มเข้ารายการยิงแล้ว'
                                        : (chatInfo && !chatInfo.canSend ? 'เข้ากลุ่มสำเร็จ (ห้องปิดสิทธิ์ส่งข้อความ จึงไม่ติ๊กยิง)' : 'เข้ากลุ่มสำเร็จ');
                                    pushAutoJoinResult(jobState, { title: finalTitle, status: 'joined', note });
                                    await supabase.from('execution_logs').insert({
                                        user_id: userId,
                                        group_name: `AUTO-JOIN: ${finalTitle}`,
                                        status: 'success',
                                        message: `✅ ${note}`
                                    });
                                }
                            }
                        } catch (joinErr) {
                            const msg = String(joinErr.message || joinErr.errorMessage || '');
                            const upper = msg.toUpperCase();
                            const floodSec = parseFloodWaitSeconds(joinErr);

                            if (upper.includes('USER_ALREADY_PARTICIPANT')) {
                                jobState.alreadyJoined++;
                                if (parsed.type === 'username') {
                                    try {
                                        const ent = await client.getEntity(parsed.username);
                                        const chatInfo = extractChatFromJoinResult({ chats: [ent] }, target.title);
                                        await safeUpsertJoinedGroup(chatInfo);
                                    } catch (e) {}
                                }
                                pushAutoJoinResult(jobState, { title: target.title, status: 'already', note: 'อยู่ในกลุ่มนี้อยู่แล้ว' });
                                await supabase.from('execution_logs').insert({
                                    user_id: userId,
                                    group_name: `AUTO-JOIN: ${target.title}`,
                                    status: 'success',
                                    message: `ℹ️ อยู่ในกลุ่ม "${target.title}" อยู่แล้ว`
                                });
                            } else if (upper.includes('INVITE_REQUEST_SENT')) {
                                didRealJoinApi = true;
                                jobState.requested++;
                                joinedBurst++;
                                reconnectAttempts = 0;
                                pushAutoJoinResult(jobState, { title: target.title, status: 'requested', note: 'ส่งคำขอเข้ากลุ่มแล้ว (รอแอดมินกลุ่มอนุมัติ)' });
                                await supabase.from('execution_logs').insert({
                                    user_id: userId,
                                    group_name: `AUTO-JOIN: ${target.title}`,
                                    status: 'success',
                                    message: `📨 ส่งคำขอเข้ากลุ่ม "${target.title}" แล้ว (รอแอดมินกลุ่มอนุมัติ)`
                                });
                            } else if (floodSec !== null) {
                                jobState.targets.unshift(target);
                                if (floodSec <= 600) {
                                    const cool = floodSec + randInt(15, 40);
                                    jobState.currentGroup = `🛡️ ติด FloodWait (${floodSec} วิ) • พักคูลดาวน์อัตโนมัติ ${cool} วิ แล้วเข้ากลุ่มต่อ`;
                                    await setAccountOnlineStatus(client, false);
                                    await sleepInterruptible(cool, jobState);
                                    joinedBurst = 0;
                                    if (jobState.isRunning) await setAccountOnlineStatus(client, true);
                                    continue;
                                } else {
                                    jobState.isRunning = false;
                                    jobState.currentGroup = `- หยุดอัตโนมัติเพราะ FloodWait นาน (${Math.ceil(floodSec / 60)} นาที) เพื่อเซฟบัญชี -`;
                                    pushAutoJoinResult(jobState, { title: target.title, status: 'failed', note: `ติด FloodWait ${Math.ceil(floodSec / 60)} นาที (หยุดพักอัตโนมัติ)` });
                                    await supabase.from('execution_logs').insert({
                                        user_id: userId,
                                        group_name: `AUTO-JOIN: ${target.title}`,
                                        status: 'error',
                                        message: `🛡️ หยุดทยอยเข้ากลุ่มอัตโนมัติเพราะ FloodWait ${floodSec} วิ`
                                    });
                                    break;
                                }
                            } else if (upper.includes('TIMEOUT') || upper.includes('DISCONNECTED')) {
                                jobState.targets.unshift(target);
                                if (reconnectAttempts < 2 && jobState.isRunning && !isServerShuttingDown) {
                                    reconnectAttempts++;
                                    shouldRetryReconnect = true;
                                    jobState.currentGroup = `🔄 สัญญาณหลุดชั่วคราว • ต่อสายใหม่ใน 20 วิ (ครั้งที่ ${reconnectAttempts}/2)`;
                                    await sleepInterruptible(20, jobState);
                                    break;
                                }
                                jobState.isRunning = false;
                                jobState.currentGroup = `- หยุดชั่วคราวเนื่องจากสัญญาณขาดหาย (${msg}) -`;
                                break;
                            } else {
                                jobState.failed++;
                                const readable = formatAutoJoinErrorThai(msg);
                                pushAutoJoinResult(jobState, { title: target.title, status: 'failed', note: readable });

                                await supabase.from('execution_logs').insert({
                                    user_id: userId,
                                    group_name: `AUTO-JOIN: ${target.title}`,
                                    status: 'error',
                                    message: `❌ เข้ากลุ่ม "${target.title}" ไม่สำเร็จ: ${readable}`
                                });

                                if (
                                    upper.includes('CHANNELS_TOO_MUCH') ||
                                    upper.includes('AUTH_KEY_UNREGISTERED') ||
                                    upper.includes('SESSION_REVOKED') ||
                                    upper.includes('USER_DEACTIVATED')
                                ) {
                                    jobState.isRunning = false;
                                    jobState.currentGroup = `- หยุดอัตโนมัติ: ${readable} -`;
                                    break;
                                }
                            }
                        }

                        // พักหน่วงเวลาเฉพาะตามประเภทผลลัพธ์ (เข้าจริงค่อยพักยาว 45–150 วิ • อยู่แล้ว/ลิงก์เสียข้ามไวใน 1–5 วิ ไม่เสียเวลา!)
                        if (jobState.targets.length > 0 && jobState.isRunning) {
                            if (didRealJoinApi) {
                                if (joinedBurst >= burstLimit) {
                                    const breakSec = mode === 'ultra_safe' ? randInt(240, 420) : randInt(150, 270);
                                    jobState.currentGroup = `☕ พักเบรกเซฟบัญชี ~${(breakSec / 60).toFixed(1)} นาที (หลังเข้ากลุ่มครบชุด ${joinedBurst} กลุ่ม)`;
                                    await setAccountOnlineStatus(client, false);
                                    await sleepInterruptible(breakSec, jobState);
                                    joinedBurst = 0;
                                    burstLimit = mode === 'ultra_safe' ? randInt(4, 6) : randInt(6, 9);
                                    if (jobState.isRunning) await setAccountOnlineStatus(client, true);
                                } else {
                                    const waitSec = mode === 'ultra_safe' ? randInt(75, 150) : randInt(45, 95);
                                    jobState.currentGroup = `⏳ พักสุ่ม ${waitSec} วิ เพื่อเซฟบัญชี (เหลืออีก ${jobState.targets.length} กลุ่ม)`;
                                    await sleepInterruptible(waitSec, jobState);
                                }
                            } else {
                                const quickSec = randInt(2, 4);
                                jobState.currentGroup = `⚡ ข้ามไปกลุ่มถัดไปใน ${quickSec} วิ (เหลืออีก ${jobState.targets.length} กลุ่ม)`;
                                await sleepInterruptible(quickSec, jobState);
                            }
                        }
                    }

                    await setAccountOnlineStatus(client, false);
                } catch (err) {
                    console.error(`Auto-join worker error for ${userId}:`, err.message);
                    if (reconnectAttempts < 2 && jobState.isRunning && !isServerShuttingDown) {
                        reconnectAttempts++;
                        shouldRetryReconnect = true;
                        jobState.currentGroup = `🔄 เชื่อมต่อ Telegram ไม่สำเร็จ • ลองใหม่ใน 25 วิ (ครั้งที่ ${reconnectAttempts}/2)`;
                        await sleepInterruptible(25, jobState);
                    } else {
                        jobState.isRunning = false;
                        jobState.currentGroup = `- เชื่อมต่อ Telegram ไม่สำเร็จ: ${formatAutoJoinErrorThai(err.message)} -`;
                    }
                } finally {
                    await client.disconnect().catch(() => {});
                }

                if (!shouldRetryReconnect) break;
            }

            // ซิงก์การติ๊กกลุ่มแยกเก็บตามเบอร์เดิม (เฉพาะถ้ายังเป็นบัญชีเดียวกันอยู่)
            const finalAcc = await getActiveTelegramAccount(userId).catch(() => null);
            if (finalAcc && normalizePhoneNumber(finalAcc.phone) === jobAccountPhone) {
                await snapshotActiveAccountGroups(userId, finalAcc).catch(() => {});
            }

            if (jobState.isRunning) {
                jobState.isRunning = false;
                jobState.nextDelay = 0;
                const reqText = jobState.requested > 0 ? ` • รออนุมัติ ${jobState.requested}` : '';
                jobState.currentGroup = `✅ ทยอยเข้ากลุ่มเสร็จสิ้น (เข้าใหม่ ${jobState.joined}${reqText} • อยู่แล้ว ${jobState.alreadyJoined} • ไม่สำเร็จ ${jobState.failed})`;
            }
        })();

        const truncNote = truncatedCount > 0 ? ` (ตัดรอบนี้ไว้สูงสุด ${MAX_JOIN_PER_BATCH} กลุ่มเพื่อความปลอดภัย)` : '';
        return res.json({
            success: true,
            message: `🚀 เริ่มระบบทยอยเข้ากลุ่มอัตโนมัติสำหรับเบอร์ ${jobAccountPhone} จำนวน ${targets.length} กลุ่มแล้ว${truncNote}`
        });
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/starter-groups/auto-join/stop', authenticateUser, (req, res) => {
    const job = userAutoJoinJobs.get(req.user.id);
    if (job) {
        job.isRunning = false;
        job.nextDelay = 0;
        const reqText = job.requested > 0 ? ` • รออนุมัติ ${job.requested}` : '';
        job.currentGroup = `- หยุดทยอยเข้ากลุ่มแล้ว (เข้าสำเร็จ ${job.joined}${reqText} • อยู่แล้ว ${job.alreadyJoined}) -`;
    }
    return res.json({ success: true, message: '⏹ สั่งหยุดระบบทยอยเข้ากลุ่มเรียบร้อยแล้ว' });
});

// ================= PUBLIC LIVE TICKER API (ANONYMIZED) =================

let publicTickerCache = { ts: 0, payload: null };

app.get('/api/public/live-ticker', async (req, res) => {
    const now = Date.now();
    if (publicTickerCache.payload && (now - publicTickerCache.ts) < 15000) {
        return res.json(publicTickerCache.payload);
    }

    try {
        // นับยอดส่งสำเร็จภายใน 24 ชั่วโมงล่าสุด (ไม่เปิดเผยตัวตนผู้ใช้)
        const since24h = new Date(now - 24 * 60 * 60 * 1000).toISOString();
        const systemNames = [
            'SMART COFFEE BREAK',
            'AUTO-LOOP (SMART JITTER)',
            'AUTO-RESUME (กันคิวหลุด)',
            'QUIET HOURS (พักช่วงดึก)'
        ];

        const [logs24Res, recentRes, groupsCountRes, starterCountRes] = await Promise.all([
            supabase
                .from('execution_logs')
                .select('group_name', { count: 'exact', head: true })
                .eq('status', 'success')
                .gte('created_at', since24h)
                .not('group_name', 'in', `(${systemNames.map(s => `"${s}"`).join(',')})`)
                .not('group_name', 'like', 'AUTO-JOIN:%'),
            supabase
                .from('execution_logs')
                .select('group_name, created_at')
                .eq('status', 'success')
                .not('group_name', 'in', `(${systemNames.map(s => `"${s}"`).join(',')})`)
                .not('group_name', 'like', 'AUTO-JOIN:%')
                .order('created_at', { ascending: false })
                .limit(12),
            supabase
                .from('groups')
                .select('id', { count: 'exact', head: true }),
            starterTableReady
                ? supabase.from('starter_groups').select('id', { count: 'exact', head: true })
                : Promise.resolve({ count: memStarterGroups.length })
        ]);

        let activeQueues = 0;
        for (const [, q] of userQueues.entries()) {
            if (q && q.isRunning) activeQueues++;
        }

        const seenNames = new Set();
        const recentDeliveries = [];
        for (const row of (recentRes.data || [])) {
            const name = String(row.group_name || '').trim();
            if (!name || seenNames.has(name)) continue;
            seenNames.add(name);
            recentDeliveries.push({
                group: name.length > 32 ? name.slice(0, 31) + '…' : name,
                time: new Date(row.created_at).toLocaleTimeString('th-TH', {
                    timeZone: 'Asia/Bangkok',
                    hour: '2-digit',
                    minute: '2-digit'
                })
            });
            if (recentDeliveries.length >= 8) break;
        }

        const starterCount = (starterCountRes && starterCountRes.count) ? starterCountRes.count : memStarterGroups.length;
        const payload = {
            success: true,
            sent24h: logs24Res.count || 0,
            totalGroups: (groupsCountRes.count || 0) + starterCount,
            starterGroupsCount: starterCount,
            activeQueues,
            recentDeliveries,
            updatedAt: new Date().toISOString()
        };

        publicTickerCache = { ts: now, payload };
        return res.json(payload);
    } catch (err) {
        return res.json({
            success: true,
            sent24h: 0,
            totalGroups: 0,
            activeQueues: 0,
            recentDeliveries: [],
            updatedAt: new Date().toISOString()
        });
    }
});

app.get('/ping', (req, res) => {
    res.status(200).send('OK');
});

// เปิดให้เข้าถึงเฉพาะโฟลเดอร์ images (ป้องกันคนนอกเปิดดูไฟล์ server.js หรือไฟล์ระบบอื่นๆ)
app.use('/images', express.static(path.join(__dirname, 'images'), {
    maxAge: '7d'
}));

// รองรับเบราว์เซอร์ที่เรียก /favicon.ico โดยตรง
app.get('/favicon.ico', (req, res) => {
    res.sendFile(path.join(__dirname, 'images', 'logo.png'));
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});


app.listen(PORT, () => {
    console.log(`🚀 TeleAuto Multi-Tenant Server กำลังทำงานที่พอร์ต ${PORT}`);
    loadSecurityTablesOnStartup().catch(console.error);
    loadStarterGroupsList().catch(console.error);
    // รอ 5 วินาทีหลังเซิร์ฟเวอร์เปิด แล้วกู้คืนคิวที่เปิดค้างไว้จาก Supabase อัตโนมัติ
    setTimeout(() => {
        autoResumeSavedQueues().catch(console.error);
    }, 5000);
});

function handleGracefulShutdown(signal) {
    if (isServerShuttingDown) return;
    isServerShuttingDown = true;
    console.log(`⚠️ ได้รับสัญญาณ ${signal} กำลังปิดเซิร์ฟเวอร์อย่างปลอดภัย (คงสถานะคิวใน Supabase ไว้กู้คืนอัตโนมัติ)...`);
    for (const [, queue] of userQueues.entries()) {
        queue.isRunning = false;
    }
    for (const [, job] of userAutoJoinJobs.entries()) {
        job.isRunning = false;
    }
    if (adminStarterCheckJob) {
        adminStarterCheckJob.isRunning = false;
    }
    setTimeout(() => process.exit(0), 1500);
}

process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));
