const router = require('express').Router();
const PaymentController = require('../controllers/payment.controller');
const { protect, restrictTo } = require('../middleware/auth');

router.use(protect, restrictTo('admin', 'receptionist'));
router.get('/config',  PaymentController.config);
router.post('/orders', PaymentController.createOrder);
router.post('/verify', PaymentController.verify);
module.exports = router;
