const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');

const app = express();
app.use(cors());
app.use(bodyParser.json());

const PORT = 4000;

// Mock HCM Database - the "Source of Truth"
let hcmBalances = [
  { employeeId: 'emp001', locationId: 'loc001', balance: 10 },
  { employeeId: 'emp001', locationId: 'loc002', balance: 15 },
  { employeeId: 'emp002', locationId: 'loc001', balance: 5 },
  { employeeId: 'emp003', locationId: 'loc001', balance: 20 },
];

// GET /hcm/balance - Get balance from HCM
app.get('/hcm/balance', (req, res) => {
  const { employeeId, locationId } = req.query;
  
  const balance = hcmBalances.find(
    (b) => b.employeeId === employeeId && b.locationId === locationId,
  );

  if (balance) {
    res.json({ balance: balance.balance });
  } else {
    res.json({ balance: 0 });
  }
});

// POST /hcm/request - Submit request to HCM
app.post('/hcm/request', (req, res) => {
  const { employeeId, locationId, days } = req.body;

  const balanceRecord = hcmBalances.find(
    (b) => b.employeeId === employeeId && b.locationId === locationId,
  );

  const currentBalance = balanceRecord ? balanceRecord.balance : 0;

  if (currentBalance >= days) {
    // Approve and deduct balance
    if (balanceRecord) {
      balanceRecord.balance -= days;
    }
    res.json({
      approved: true,
      balance: balanceRecord ? balanceRecord.balance : 0,
    });
  } else {
    // Reject - insufficient balance
    res.json({
      approved: false,
      balance: currentBalance,
      error: 'Insufficient balance',
    });
  }
});

// POST /hcm/update-balance - Batch endpoint to get all balances
app.post('/hcm/update-balance', (req, res) => {
  // Simulate HCM sending entire corpus
  res.json({
    balances: hcmBalances.map(b => ({ ...b })),
  });
});

// POST /hcm/reset - Reset balances (for testing)
app.post('/hcm/reset', (req, res) => {
  hcmBalances = [
    { employeeId: 'emp001', locationId: 'loc001', balance: 10 },
    { employeeId: 'emp001', locationId: 'loc002', balance: 15 },
    { employeeId: 'emp002', locationId: 'loc001', balance: 5 },
    { employeeId: 'emp003', locationId: 'loc001', balance: 20 },
  ];
  res.json({ success: true, message: 'Balances reset' });
});

// POST /hcm/add-balance - Add balance to simulate work anniversary
app.post('/hcm/add-balance', (req, res) => {
  const { employeeId, locationId, days } = req.body;
  
  const balanceRecord = hcmBalances.find(
    (b) => b.employeeId === employeeId && b.locationId === locationId,
  );

  if (balanceRecord) {
    balanceRecord.balance += days;
    res.json({ success: true, balance: balanceRecord.balance });
  } else {
    hcmBalances.push({ employeeId, locationId, balance: days });
    res.json({ success: true, balance: days });
  }
});

app.listen(PORT, () => {
  console.log(`Mock HCM Server running on http://localhost:${PORT}`);
});