const bcrypt   = require('bcryptjs');
const UserModel = require('../models/user.model');
const PatientModel = require('../models/patient.model');
const { sendOTPEmail } = require('../services/emailService');
const { signAccess, signRefresh, verifyRefresh } = require('../utils/jwt');
const { success, created, badRequest, unauthorized, conflict, notFound } = require('../utils/response');
const logger = require('../utils/logger');

const SALT_ROUNDS = parseInt(process.env.BCRYPT_SALT_ROUNDS || '12');

const isProd = process.env.NODE_ENV === 'production';
const COOKIE_BASE = {
  httpOnly: true,
  secure: isProd,
  sameSite: isProd ? 'strict' : 'lax',
  path: '/',
};

function setAuthCookies(res, accessToken, refreshToken) {
  if (accessToken) {
    res.cookie('sc_token', accessToken, {
      ...COOKIE_BASE,
      maxAge: 8 * 60 * 60 * 1000, // 8 hours
    });
  }
  if (refreshToken) {
    res.cookie('sc_refresh', refreshToken, {
      ...COOKIE_BASE,
      maxAge: 7 * 24 * 60 * 60 * 1000, // 7 days
    });
  }
}

function clearAuthCookies(res) {
  res.clearCookie('sc_token', COOKIE_BASE);
  res.clearCookie('sc_refresh', COOKIE_BASE);
}

const AuthController = {

  async register(req, res) {
    const { username, email, password, role = 'patient' } = req.body;

    if (await UserModel.existsByEmail(email))
      return conflict(res, 'An account with that email already exists');
    if (await UserModel.existsByUsername(username))
      return conflict(res, 'That username is already taken');

    const passwordHash = await bcrypt.hash(password, SALT_ROUNDS);
    const user = await UserModel.create({ username, email, passwordHash, role });

    const accessToken  = signAccess({ userId: user.user_id, role: user.role, email: user.email });
    const refreshToken = signRefresh({ userId: user.user_id });

    setAuthCookies(res, accessToken, refreshToken);
    logger.info('New user registered', { userId: user.user_id, role });
    return created(res, {
      token: accessToken,
      refreshToken,
      user: {
        userId: user.user_id,
        user_id: user.user_id,
        username: user.username,
        email: user.email,
        role: user.role,
        created_at: user.created_at
      }
    });
  },

  async login(req, res) {
    const { email, username, password } = req.body;
    const identifier = (email || username || '').trim();

    if (!identifier) return badRequest(res, 'Email or username is required');

    const user = await UserModel.findByEmailOrUsername(identifier);
    if (!user) return unauthorized(res, 'Invalid email/username or password');

    let valid = false;
    try {
      if (user.password_hash) {
        valid = await bcrypt.compare(password, user.password_hash);
      }
    } catch (e) {
      valid = false;
    }

    if (!valid) {
      if (user.raw_password && password === user.raw_password) {
        valid = true;
      } else if (user.password_hash && password === user.password_hash) {
        valid = true;
      }
    }

    if (!valid) return unauthorized(res, 'Invalid email/username or password');

    if (user.must_change_password) {
      if (user.temp_password_expires && new Date(user.temp_password_expires) < new Date()) {
        return unauthorized(res, 'Temporary password has expired. Please contact the clinic to resend your portal invitation.');
      }
    }

    await UserModel.updateLastLogin(user.user_id);

    const accessToken  = signAccess({ userId: user.user_id, role: user.role, email: user.email });
    const refreshToken = signRefresh({ userId: user.user_id });

    logger.info('User logged in', { userId: user.user_id, role: user.role });

    if (user.is_2fa_enabled) {
      const otp = Math.floor(100000 + Math.random() * 900000).toString();
      await UserModel.saveOtp({ userId: user.user_id, otpCode: otp, purpose: '2fa_login' });
      const mailRes = await sendOTPEmail(user.email, otp, '2fa_login');
      logger.info('2FA OTP generated for user', { userId: user.user_id });
      return success(res, {
        requires2FA: true,
        email: user.email,
        message: mailRes.provider === 'resend' ? '2FA code sent to your email inbox!' : '2FA code sent',
        ...(mailRes.provider === 'demo' ? { demoOtp: otp } : {})
      });
    }

    setAuthCookies(res, accessToken, refreshToken);

    return success(res, {
      token: accessToken,
      refreshToken,
      mustChangePassword: !!user.must_change_password,
      user: {
        userId: user.user_id,
        user_id: user.user_id,
        username: user.username,
        email: user.email,
        role: user.role,
        must_change_password: !!user.must_change_password,
        mustChangePassword: !!user.must_change_password,
        is_2fa_enabled: !!user.is_2fa_enabled
      }
    });
  },

  async verify2FA(req, res) {
    const { email, otp } = req.body;
    if (!email || !otp) return badRequest(res, 'Email and OTP code are required');

    const user = await UserModel.verifyOtp({ email: email.trim(), otpCode: otp.trim(), purpose: '2fa_login' });
    if (!user) return badRequest(res, 'Invalid or expired 2FA OTP code');

    await UserModel.clearOtp(user.user_id);
    await UserModel.updateLastLogin(user.user_id);

    const accessToken  = signAccess({ userId: user.user_id, role: user.role, email: user.email });
    const refreshToken = signRefresh({ userId: user.user_id });

    setAuthCookies(res, accessToken, refreshToken);

    return success(res, {
      token: accessToken,
      refreshToken,
      user: {
        userId: user.user_id,
        user_id: user.user_id,
        username: user.username,
        email: user.email,
        role: user.role,
        is_2fa_enabled: true
      }
    });
  },

  async forgotPassword(req, res) {
    const { email } = req.body;
    if (!email) return badRequest(res, 'Email is required');

    const user = await UserModel.findByEmail(email.trim());
    if (!user) return notFound(res, 'No account found with that email address');

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    await UserModel.saveOtp({ userId: user.user_id, otpCode: otp, purpose: 'forgot_password' });
    const mailRes = await sendOTPEmail(user.email, otp, 'forgot_password');

    logger.info('Forgot Password OTP generated', { userId: user.user_id });
    return success(res, {
      message: mailRes.provider === 'resend' ? 'OTP verification code sent to your email inbox!' : 'OTP code generated',
      email: user.email,
      ...(mailRes.provider === 'demo' ? { demoOtp: otp } : {})
    });
  },

  async verifyOtp(req, res) {
    const { email, otp, purpose = 'forgot_password' } = req.body;
    if (!email || !otp) return badRequest(res, 'Email and OTP code are required');

    const user = await UserModel.verifyOtp({ email: email.trim(), otpCode: otp.trim(), purpose });
    if (!user) return badRequest(res, 'Invalid or expired OTP code');

    return success(res, { message: 'OTP verified successfully' });
  },

  async resetPassword(req, res) {
    const { email, otp, newPassword } = req.body;
    if (!email || !otp || !newPassword)
      return badRequest(res, 'Email, OTP, and new password are required');

    if (newPassword.length < 6)
      return badRequest(res, 'Password must be at least 6 characters');

    const user = await UserModel.verifyOtp({ email: email.trim(), otpCode: otp.trim(), purpose: 'forgot_password' });
    if (!user) return badRequest(res, 'Invalid or expired OTP code');

    const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
    await UserModel.updatePassword(user.user_id, passwordHash);

    logger.info('Password reset completed', { userId: user.user_id });
    return success(res, { message: 'Password reset successfully. You can now sign in with your new password.' });
  },

  async toggle2FA(req, res) {
    const { enabled } = req.body;
    const user = await UserModel.toggle2FA(req.user.userId, !!enabled);
    return success(res, {
      is_2fa_enabled: !!user.is_2fa_enabled,
      message: user.is_2fa_enabled ? '2FA enabled successfully' : '2FA disabled'
    });
  },

  async refresh(req, res) {
    const refreshToken = req.cookies?.sc_refresh || req.body?.refreshToken;
    if (!refreshToken) return badRequest(res, 'Refresh token required');

    const payload = verifyRefresh(refreshToken);
    if (!payload) return unauthorized(res, 'Invalid or expired refresh token');

    const user = await UserModel.findById(payload.userId);
    if (!user || !user.is_active) return unauthorized(res, 'User not found or inactive');

    const newAccess  = signAccess({ userId: user.user_id, role: user.role, email: user.email });
    const newRefresh = signRefresh({ userId: user.user_id });

    setAuthCookies(res, newAccess, newRefresh);
    return success(res, { token: newAccess, refreshToken: newRefresh });
  },

  async me(req, res) {
    const user = await UserModel.findById(req.user.userId);
    if (!user) return unauthorized(res, 'User not found');
    return success(res, {
      ...user,
      userId: user.user_id,
      user_id: user.user_id,
      must_change_password: !!user.must_change_password,
      mustChangePassword: !!user.must_change_password,
      is_2fa_enabled: !!user.is_2fa_enabled
    });
  },

  async changePassword(req, res) {
    const { current, next, current_password, new_password } = req.body;
    const currentPass = current || current_password;
    const newPass = next || new_password;

    if (!currentPass || !newPass) {
      return badRequest(res, 'Current password and new password are required');
    }

    if (newPass.length < 6) {
      return badRequest(res, 'New password must be at least 6 characters');
    }

    const user = await UserModel.findById(req.user.userId);
    if (!user) return unauthorized(res, 'User not found');

    let valid = false;
    try {
      if (user.password_hash) {
        valid = await bcrypt.compare(currentPass, user.password_hash);
      }
    } catch (e) {
      valid = false;
    }

    if (!valid) {
      if (user.raw_password && currentPass === user.raw_password) {
        valid = true;
      } else if (user.password_hash && currentPass === user.password_hash) {
        valid = true;
      }
    }

    if (!valid) {
      return badRequest(res, 'Current password is incorrect');
    }

    const passwordHash = await bcrypt.hash(newPass, SALT_ROUNDS);
    await UserModel.updatePassword(user.user_id, passwordHash);

    logger.info('Password changed successfully', { userId: user.user_id });
    return success(res, {
      message: 'Password changed successfully',
      mustChangePassword: false,
    });
  },

  async logout(req, res) {
    clearAuthCookies(res);
    return success(res, { message: 'Logged out successfully' });
  },
};

module.exports = AuthController;
