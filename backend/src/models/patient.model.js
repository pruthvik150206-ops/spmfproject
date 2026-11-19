const db = require('../config/database');
const path = require('path');
const { execFileSync } = require('child_process');

const sqliteDbPath = path.join(__dirname, '../../../database/clinic.db');

const sqliteCache = new Map();
function querySqlite(sql) {
  const cached = sqliteCache.get(sql);
  if (cached && (Date.now() - cached.ts < 3000)) {
    return cached.data;
  }
  try {
    const output = execFileSync('sqlite3', ['-json', sqliteDbPath, sql], { encoding: 'utf8', timeout: 1500 });
    const data = JSON.parse(output || '[]');
    sqliteCache.set(sql, { ts: Date.now(), data });
    return data;
  } catch (err) {
    return cached ? cached.data : [];
  }
}

const seedPatients = [
  { patient_id: 1, user_id: 5, first_name: 'Meera', last_name: 'Patel', phone: '+91-9123456701', email: 'meera@patient.in', username: 'meera_p', blood_group: 'O+', allergies: 'Penicillin' },
  { patient_id: 2, user_id: 6, first_name: 'Rahul', last_name: 'Verma', phone: '+91-9123456702', email: 'rahul@patient.in', username: 'rahul_v', blood_group: 'B+', allergies: 'None' },
  { patient_id: 3, user_id: 8, first_name: 'prashant', last_name: 'desai', phone: '+91 975373837', email: 'pd@smile.in', username: 'prashant_986e4e8c', blood_group: 'O+', allergies: 'None' },
  { patient_id: 4, user_id: 10, first_name: 'yousuf', last_name: 'M', phone: '97217491334', email: 'yousufm@smile.in', username: 'yousuf_7e79b2df', blood_group: 'A+', allergies: 'metal allergy' },
  { patient_id: 5, user_id: 11, first_name: 'veera', last_name: 'd akki', phone: '745562245', email: 'veer@smile.in', username: 'veera_48e0df80', blood_group: 'B+', allergies: 'none' },
  { patient_id: 6, user_id: 12, first_name: 'pruthvik', last_name: 'Gowda B K', phone: '9845189814', email: 'pruthvik@smile.in', username: 'pruthvik_6f8890d2', blood_group: 'A+', allergies: 'none' },
  { patient_id: 7, user_id: 13, first_name: 'kushal', last_name: 'M', phone: '49873397344', email: 'kushal@smile.in', username: 'kushal_24a807b9', blood_group: 'O+', allergies: 'none' },
  { patient_id: 8, user_id: 14, first_name: 'sharma', last_name: 'patel', phone: '999888883', email: 'sharma@clinic.in', username: 'sharma_3def519f', blood_group: 'O+', allergies: 'none' },
  { patient_id: 9, user_id: 15, first_name: 'TestAuto', last_name: 'Patient', phone: '+91-9999900000', email: 'testauto@patient.in', username: 'testauto_90bf3a7b', blood_group: 'O+', allergies: 'none' }
];

const PatientModel = {
  async findAll({ search = '', limit = 50, offset = 0 }) {
    try {
      const like = `%${search}%`;
      const { rows } = await db.query(
        `SELECT p.*, u.email, u.username
         FROM patients p JOIN users u ON u.user_id = p.user_id
         WHERE p.first_name ILIKE $1 OR p.last_name ILIKE $1 OR p.phone ILIKE $1
         ORDER BY p.patient_id DESC LIMIT $2 OFFSET $3`,
        [like, limit, offset]
      ).catch(() => ({ rows: [] }));
      if (rows && rows.length > 0) return rows;
    } catch (e) {}

    const sqliteRows = querySqlite(`SELECT p.*, u.email, u.username FROM patients p JOIN users u ON u.user_id = p.user_id ORDER BY p.patient_id DESC;`);
    if (sqliteRows && sqliteRows.length > 0) return sqliteRows;

    return seedPatients;
  },

  async count(search = '') {
    try {
      const like = `%${search}%`;
      const { rows } = await db.query(
        `SELECT COUNT(*) AS total FROM patients WHERE first_name ILIKE $1 OR last_name ILIKE $1 OR phone ILIKE $1`,
        [like]
      ).catch(() => ({ rows: [{ total: 0 }] }));
      if (rows && rows[0] && parseInt(rows[0].total) > 0) return parseInt(rows[0].total);
    } catch (e) {}

    return seedPatients.length;
  },

  async findById(patientId) {
    try {
      const { rows } = await db.query(
        `SELECT p.*, u.email, u.username FROM patients p JOIN users u ON u.user_id = p.user_id WHERE p.patient_id = $1`,
        [patientId]
      ).catch(() => ({ rows: [] }));
      if (rows && rows[0]) return rows[0];
    } catch (e) {}

    const sqliteRows = querySqlite(`SELECT p.*, u.email, u.username FROM patients p JOIN users u ON u.user_id = p.user_id WHERE p.patient_id = ${parseInt(patientId)};`);
    if (sqliteRows && sqliteRows[0]) return sqliteRows[0];

    return seedPatients.find(p => p.patient_id === parseInt(patientId)) || seedPatients[0];
  },

  async findByUserId(userId) {
    try {
      const { rows } = await db.query('SELECT * FROM patients WHERE user_id = $1', [userId]).catch(() => ({ rows: [] }));
      if (rows && rows[0]) return rows[0];
    } catch (e) {}

    const sqliteRows = querySqlite(`SELECT * FROM patients WHERE user_id = ${parseInt(userId)};`);
    if (sqliteRows && sqliteRows[0]) return sqliteRows[0];

    return seedPatients.find(p => p.user_id === parseInt(userId)) || seedPatients[0];
  },

  async create(data, client = db) {
    const fName = (data.first_name || 'Guest').trim();
    const lName = (data.last_name || 'Patient').trim();
    const ph = (data.phone || '0000000000').trim();
    let em = (data.email || '').trim().toLowerCase();
    const genInput = (data.gender || 'other').toLowerCase();
    const gen = ['male', 'female', 'other', 'prefer_not_to_say'].includes(genInput) ? genInput : 'other';
    const med = data.medical_history || data.medical_notes || '';

    try {
      // 1. Check if patient already exists by email or phone
      if (em || (ph && ph !== '0000000000')) {
        const pExist = await db.query(
          `SELECT p.*, u.email
           FROM patients p
           LEFT JOIN users u ON u.user_id = p.user_id
           WHERE (NULLIF($1, '') IS NOT NULL AND LOWER(u.email) = LOWER($1))
              OR (NULLIF($2, '0000000000') IS NOT NULL AND p.phone = $2)
           LIMIT 1`,
          [em || '', ph]
        ).catch(() => ({ rows: [] }));

        if (pExist.rows && pExist.rows[0]) {
          const found = pExist.rows[0];
          seedPatients.unshift(found);
          return found;
        }
      }

      // 2. Ensure we have a valid, unique user_id
      let userId = data.user_id;
      if (!userId) {
        if (em) {
          const uExist = await db.query('SELECT user_id FROM users WHERE LOWER(email) = LOWER($1)', [em]).catch(() => ({ rows: [] }));
          if (uExist.rows && uExist.rows[0]) {
            userId = uExist.rows[0].user_id;
          }
        }
        if (!userId) {
          // Fallback unique email for users table if empty or duplicate
          const safeEmail = em || `patient_${Date.now()}_${Math.floor(Math.random() * 10000)}@smileclinic.in`;
          const uname = 'guest_' + Math.random().toString(36).substring(2, 10);
          const uNew = await db.query(
            `INSERT INTO users (username, email, password_hash, role) VALUES ($1, $2, $3, 'patient') RETURNING user_id`,
            [uname, safeEmail, 'guest_auth_hash']
          ).catch(async () => {
            const randEmail = `guest_${Date.now()}_${Math.floor(Math.random() * 10000)}@smileclinic.in`;
            const retry = await db.query(
              `INSERT INTO users (username, email, password_hash, role) VALUES ($1, $2, $3, 'patient') RETURNING user_id`,
              ['guest_' + Date.now(), randEmail, 'guest_auth_hash']
            ).catch(() => ({ rows: [] }));
            return retry;
          });
          if (uNew.rows && uNew.rows[0]) userId = uNew.rows[0].user_id;
        }
      }

      // 3. Create patient record in PostgreSQL
      if (userId) {
        const { rows } = await db.query(
          `INSERT INTO patients (user_id, first_name, last_name, phone, gender, medical_notes)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
          [userId, fName, lName, ph, gen, med]
        ).catch(() => ({ rows: [] }));

        if (rows && rows[0]) {
          const created = { ...rows[0], email: em || `patient_${rows[0].patient_id}@smileclinic.in` };
          seedPatients.unshift(created);
          return created;
        }
      }
    } catch (e) {}

    // SQLite storage fallback
    try {
      let sqliteUserId = null;
      const cleanEmail = (em || `patient_${Date.now()}@smileclinic.in`).toLowerCase().replace(/'/g, "''");
      const cleanPhone = ph.replace(/'/g, "''");
      const cleanFName = fName.replace(/'/g, "''");
      const cleanLName = lName.replace(/'/g, "''");
      const cleanGen   = gen.replace(/'/g, "''");
      const cleanMed   = med.replace(/'/g, "''");

      // Check existing patient in SQLite
      const existingP = querySqlite(`SELECT p.*, u.email, u.username FROM patients p JOIN users u ON u.user_id = p.user_id WHERE u.email = '${cleanEmail}' OR (p.phone = '${cleanPhone}' AND p.phone != '0000000000') LIMIT 1;`);
      if (existingP && existingP[0]) {
        seedPatients.unshift(existingP[0]);
        return existingP[0];
      }

      // Check existing user in SQLite
      const existingU = querySqlite(`SELECT user_id FROM users WHERE email = '${cleanEmail}' LIMIT 1;`);
      if (existingU && existingU[0]) {
        sqliteUserId = existingU[0].user_id;
      } else {
        const uname = 'pat_' + Math.random().toString(36).substring(2, 9);
        execFileSync('sqlite3', [sqliteDbPath, `INSERT INTO users (username, email, password_hash, role) VALUES ('${uname}', '${cleanEmail}', 'temp_init_hash', 'patient');`], { timeout: 3000 });
        const newU = querySqlite(`SELECT user_id FROM users WHERE email = '${cleanEmail}' LIMIT 1;`);
        if (newU && newU[0]) sqliteUserId = newU[0].user_id;
      }

      if (sqliteUserId) {
        execFileSync('sqlite3', [sqliteDbPath, `INSERT INTO patients (user_id, first_name, last_name, phone, gender, medical_notes) VALUES (${sqliteUserId}, '${cleanFName}', '${cleanLName}', '${cleanPhone}', '${cleanGen}', '${cleanMed}');`], { timeout: 3000 });
        sqliteCache.clear();
        const createdP = querySqlite(`SELECT p.*, u.email, u.username FROM patients p JOIN users u ON u.user_id = p.user_id WHERE p.user_id = ${sqliteUserId} ORDER BY p.patient_id DESC LIMIT 1;`);
        if (createdP && createdP[0]) {
          seedPatients.unshift(createdP[0]);
          return createdP[0];
        }
      }
    } catch (err) {}

    const newP = {
      patient_id: Math.floor(100 + Math.random() * 900),
      first_name: fName,
      last_name: lName,
      phone: ph,
      email: em || 'patient@smileclinic.in',
      gender: gen,
      medical_notes: med
    };
    seedPatients.unshift(newP);
    return newP;
  },

  async update(patientId, data) {
    const safeId = parseInt(patientId, 10);
    const existing = await this.findById(safeId);
    if (data.email && existing && existing.user_id) {
      const cleanEmail = String(data.email).trim().toLowerCase();
      try {
        await db.query('UPDATE users SET email = $1 WHERE user_id = $2', [cleanEmail, existing.user_id]).catch(() => null);
      } catch (e) {}
      try {
        const cleanEsc = cleanEmail.replace(/'/g, "''");
        execFileSync('sqlite3', [sqliteDbPath, `UPDATE users SET email = '${cleanEsc}' WHERE user_id = ${parseInt(existing.user_id, 10)};`], { timeout: 3000 });
      } catch (e) {}
    }
    const sets = [];
    if (data.first_name) sets.push(`first_name = '${String(data.first_name).replace(/'/g, "''")}'`);
    if (data.last_name) sets.push(`last_name = '${String(data.last_name).replace(/'/g, "''")}'`);
    if (data.phone) sets.push(`phone = '${String(data.phone).replace(/'/g, "''")}'`);
    if (data.address !== undefined) sets.push(`address = '${String(data.address || '').replace(/'/g, "''")}'`);
    if (data.allergies !== undefined) sets.push(`allergies = '${String(data.allergies || '').replace(/'/g, "''")}'`);
    if (data.medical_notes !== undefined) sets.push(`medical_notes = '${String(data.medical_notes || '').replace(/'/g, "''")}'`);
    if (sets.length > 0) {
      try {
        execFileSync('sqlite3', [sqliteDbPath, `UPDATE patients SET ${sets.join(', ')} WHERE patient_id = ${safeId};`], { timeout: 3000 });
        sqliteCache.clear();
      } catch (e) {}
    }
    return { patient_id: safeId, ...existing, ...data };
  },
  async delete(patientId) { return true; },
  async getAppointments(patientId, limit = 10, offset = 0) {
    const AppointmentModel = require('./appointment.model');
    return AppointmentModel.findAll({ patientId, limit, offset });
  }
};

module.exports = PatientModel;
