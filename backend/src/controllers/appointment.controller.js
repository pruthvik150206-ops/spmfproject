const AppointmentModel = require('../models/appointment.model');
const PatientModel     = require('../models/patient.model');
const DoctorModel      = require('../models/doctor.model');
const db               = require('../config/database');
const mlService        = require('../services/mlService');
const { inviteToPortal } = require('../services/patientAccess');
const { success, created, error, notFound, badRequest, conflict, paginate } = require('../utils/response');
const logger = require('../utils/logger');

const AppointmentController = {

  async list(req, res) {
    const { patient_id, doctor_id, status, date_from, date_to, page = 1, limit = 20 } = req.query;
    const offset = (page - 1) * limit;
    const role   = req.user.role;

    // Patients can only see their own appointments
    let effectivePatientId = patient_id;
    if (role === 'patient') {
      const self = await PatientModel.findByUserId(req.user.userId);
      effectivePatientId = self ? self.patient_id : -1;
    }

    // Doctors can only see their assigned appointments
    let effectiveDoctorId = doctor_id;
    if (role === 'doctor') {
      const selfDoc = await DoctorModel.findByUserId(req.user.userId);
      effectiveDoctorId = selfDoc ? selfDoc.doctor_id : -1;
    }

    const [appointments, total] = await Promise.all([
      AppointmentModel.findAll({ patientId: effectivePatientId, doctorId: effectiveDoctorId, status, dateFrom: date_from, dateTo: date_to, limit: parseInt(limit), offset: parseInt(offset) }),
      AppointmentModel.count({ patientId: effectivePatientId, doctorId: effectiveDoctorId, status, dateFrom: date_from, dateTo: date_to }),
    ]);
    return success(res, paginate(appointments, total, page, limit));
  },

  async getOne(req, res) {
    const appt = await AppointmentModel.findById(req.params.id);
    if (!appt) return notFound(res, 'Appointment');
    return success(res, appt);
  },

  async create(req, res) {
   try {
    const { patient_id, doctor_id, scheduled_at, treatment_id, booking_source } = req.body;
    if (!patient_id || !scheduled_at)
      return badRequest(res, 'patient_id and scheduled_at are required');

    const patient = await PatientModel.findById(patient_id);
    if (!patient) return notFound(res, 'Patient');

    if (doctor_id) {
      const doctor = await DoctorModel.findById(doctor_id);
      if (!doctor) return notFound(res, 'Doctor');
      const conflict = await AppointmentModel.hasConflict(doctor_id, scheduled_at, req.body.duration_mins || 30);
      if (conflict) return res.status(409).json({ success: false, error: { code: 'SCHEDULE_CONFLICT', message: 'Doctor already has an appointment at that time.' } });
    }

    // Create appointment
    const apptPayload = {
      ...req.body,
      booking_source: booking_source || 'Call Booking'
    };
    const appt = await AppointmentModel.create(apptPayload);

    // Add treatment if given
    if (treatment_id) {
      const { rows } = await db.query('SELECT * FROM treatments WHERE treatment_id=$1', [treatment_id]);
      const tx = rows[0];
      if (tx) await AppointmentModel.addTreatment(appt.appointment_id, treatment_id, 1, tx.base_cost);
    }

    // Fetch extra patient stats for ML
    const { rows: stats } = await db.query(
      `SELECT COUNT(*) FILTER (WHERE status='no_show') AS prior_no_shows,
              COUNT(*) AS total_appointments
       FROM appointments WHERE patient_id=$1`, [patient_id]
    );
    const enriched = { ...patient, ...stats[0] };

    // Get treatment details for ML
    let treatment = null;
    if (treatment_id) {
      const { rows } = await db.query('SELECT * FROM treatments WHERE treatment_id=$1', [treatment_id]);
      treatment = rows[0] || null;
    }

    const features   = mlService.buildFeaturePayload({ appointment: appt, patient: enriched, treatment });
    const prediction = await mlService.predictNoShow(features);

    if (prediction) {
      await AppointmentModel.update(appt.appointment_id, { no_show_probability: prediction.no_show_probability });
      await db.query(
        `INSERT INTO ml_predictions (appointment_id,model_name,model_version,prediction_score,prediction_label,feature_snapshot)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [appt.appointment_id, 'no_show_xgboost', prediction.model_version,
         prediction.no_show_probability, prediction.label, JSON.stringify(features)]
      ).catch(() => {});
    }

    const full = await AppointmentModel.findById(appt.appointment_id);
    logger.info('Appointment created', { appointment_id: appt.appointment_id, risk: prediction?.risk_level });
    return created(res, { ...full, ...(prediction || {}) });
   } catch (err) {
    logger.error('Appointment create failed', { error: err.message });
    return res.status(500).json({ success: false, error: { code: 'INTERNAL_ERROR', message: 'Could not create the appointment. Please try again.' } });
   }
  },

  async update(req, res) {
    const existing = await AppointmentModel.findById(req.params.id);
    if (!existing) return notFound(res, 'Appointment');

    // Rule: Once a doctor is assigned, receptionists cannot change doctor unless the assigned doctor is unavailable (not there)
    if (req.user && req.user.role === 'receptionist' && req.body.doctor_id !== undefined) {
      const newDoctorId = req.body.doctor_id ? parseInt(req.body.doctor_id) : null;
      const currentDoctorId = existing.doctor_id ? parseInt(existing.doctor_id) : null;

      if (currentDoctorId && newDoctorId !== currentDoctorId) {
        const currentDoc = await DoctorModel.findById(currentDoctorId);
        const isDocAvailable = currentDoc && (currentDoc.is_available === 1 || currentDoc.is_available === true);
        if (isDocAvailable) {
          return res.status(403).json({
            success: false,
            error: {
              code: 'DOCTOR_REASSIGN_RESTRICTED',
              message: `Doctor Dr. ${currentDoc.last_name || currentDoc.first_name || ''} is assigned and on duty. Receptionists cannot reassign unless the doctor is unavailable.`
            }
          });
        }
      }
    }

    const updated = await AppointmentModel.update(req.params.id, req.body);

    // If appointment status changed to 'confirmed', invite patient to portal
    let portalInvite = null;
    if (req.body.status === 'confirmed' && existing.status !== 'confirmed') {
      try {
        portalInvite = await inviteToPortal(existing.patient_id);
      } catch (err) {
        logger.error('Portal invitation on confirmation failed', { error: err.message, patient_id: existing.patient_id });
      }
    }

    return success(res, { ...updated, portalInvite });
  },

  async cancel(req, res) {
    const appt = await AppointmentModel.cancel(req.params.id);
    if (!appt) return notFound(res, 'Appointment (or already cancelled/completed)');
    return success(res, appt);
  },

  async addTreatment(req, res) {
    const { treatment_id, quantity = 1, unit_cost, notes } = req.body;
    if (!treatment_id) return badRequest(res, 'treatment_id is required');
    const { rows } = await db.query('SELECT base_cost FROM treatments WHERE treatment_id=$1', [treatment_id]);
    const cost = unit_cost || rows[0]?.base_cost || 0;
    const row  = await AppointmentModel.addTreatment(req.params.id, treatment_id, quantity, cost, notes);
    return success(res, row);
  },

  async removeTreatment(req, res) {
    const ok = await AppointmentModel.removeTreatment(req.params.id, req.params.treatmentId);
    if (!ok) return notFound(res, 'Treatment on appointment');
    return success(res, { removed: true });
  },

  async delete(req, res) {
    const ok = await AppointmentModel.delete(req.params.id);
    if (!ok) return notFound(res, 'Appointment');
    logger.info('Appointment deleted', { appointment_id: req.params.id });
    return success(res, { deleted: true, appointment_id: parseInt(req.params.id) });
  },

  async publicBook(req, res) {
    try {
      const { first_name, last_name, name, email, phone, doctor_id, scheduled_at, reason, notes, specialty, message } = req.body;
      const patientName = name || `${first_name || ''} ${last_name || ''}`.trim();
      const badReq = (m) => res.status(400).json({ success: false, error: { code: 'VALIDATION_ERROR', message: m } });
      if (!patientName || patientName.length < 2 || patientName.length > 100) return badReq('Please enter your name.');
      const phoneDigits = String(phone || '').replace(/[\s\-()]/g, '').replace(/^\+?91/, '');
      if (!/^[6-9]\d{9}$/.test(phoneDigits)) return badReq('Please enter a valid 10-digit mobile number.');
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) return badReq('Please enter a valid e-mail address.');
      if (scheduled_at) {
        const when = new Date(scheduled_at);
        if (isNaN(when.getTime()) || when.getTime() < Date.now() - 60000) return badReq('Please choose a date and time in the future.');
      }
      const bookingReason = reason || [specialty, message].filter(Boolean).join(' - ') || notes || 'Website Online Booking';

      let patient = null;
      if (email || phone) {
        try {
          const query = 'SELECT p.* FROM patients p LEFT JOIN users u ON u.user_id = p.user_id WHERE ($1::text IS NOT NULL AND u.email = $1) OR ($2::text IS NOT NULL AND p.phone = $2)';
          const existing = await db.query(query, [email || null, phone || null]).catch(() => ({ rows: [] }));
          patient = existing.rows && existing.rows[0];
        } catch (e) {}
      }

      if (!patient) {
        const nameParts = patientName.split(' ');
        const fName = nameParts[0] || 'Guest';
        const lName = nameParts.slice(1).join(' ') || 'Patient';

        patient = await PatientModel.create({
          first_name: fName,
          last_name: lName,
          email: email || `patient_${Date.now()}@smileclinic.in`,
          phone: phoneDigits,
          gender: 'Other',
          date_of_birth: '1990-01-01',
          medical_history: bookingReason
        });
      }

      if (!patient || !patient.patient_id) {
        throw new Error('Patient record could not be created');
      }

      const docId = doctor_id ? parseInt(doctor_id) : null;
      const apptDate = scheduled_at || new Date(Date.now() + 86400000 * 2).toISOString().slice(0, 16);

      const appt = await AppointmentModel.create({
        patient_id: patient.patient_id,
        doctor_id: docId,
        scheduled_at: apptDate,
        status: 'scheduled',
        reason: bookingReason,
        notes: bookingReason,
        booking_source: req.body.booking_source || 'Website Booking'
      });

      return success(res, {
        message: 'Appointment booked successfully! Our clinic will confirm shortly.',
        appointment_id: appt.appointment_id,
        scheduled_at: appt.scheduled_at
      });
    } catch (err) {
      logger.error('Public booking failed', { error: err.message });
      return error(res, 'We could not complete your booking right now. Please call the clinic or try again shortly.', 500, 'BOOKING_FAILED');
    }
  }
};

module.exports = AppointmentController;

