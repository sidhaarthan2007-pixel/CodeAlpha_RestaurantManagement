const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const app = express();
const PORT = 3000;

const db = new DatabaseSync('restaurant.db');
db.exec('PRAGMA foreign_keys = ON');

// Create database tables: menu_items, inventory, tables, reservations, orders
db.exec(`
  CREATE TABLE IF NOT EXISTS menu_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    price REAL NOT NULL,
    available INTEGER DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS inventory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    menu_item_id INTEGER UNIQUE NOT NULL,
    item_name TEXT NOT NULL,
    stock_qty INTEGER NOT NULL DEFAULT 0,
    low_stock_limit INTEGER NOT NULL DEFAULT 5,
    FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS tables (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_number INTEGER UNIQUE NOT NULL,
    capacity INTEGER NOT NULL,
    status TEXT DEFAULT 'available' -- 'available' | 'reserved' | 'occupied'
  );

  CREATE TABLE IF NOT EXISTS reservations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_name TEXT NOT NULL,
    phone TEXT NOT NULL,
    table_id INTEGER NOT NULL,
    reservation_time TEXT NOT NULL,
    guests INTEGER NOT NULL,
    status TEXT DEFAULT 'booked',
    FOREIGN KEY (table_id) REFERENCES tables(id)
  );

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    table_id INTEGER,
    customer_name TEXT NOT NULL,
    items_summary TEXT NOT NULL,
    total_amount REAL NOT NULL,
    status TEXT DEFAULT 'placed',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// Seed initial menu, inventory, and tables if database is empty
const count = db.prepare('SELECT COUNT(*) as total FROM menu_items').get().total;
if (count === 0) {
  const addMenu = db.prepare('INSERT INTO menu_items (name, category, price) VALUES (?, ?, ?)');
  const addStock = db.prepare('INSERT INTO inventory (menu_item_id, item_name, stock_qty, low_stock_limit) VALUES (?, ?, ?, ?)');

  const starterItems = [
    ['Margherita Pizza', 'Main Course', 299, 15, 5],
    ['Paneer Tikka Burger', 'Fast Food', 189, 20, 5],
    ['Cold Coffee', 'Beverages', 110, 25, 6],
    ['Pasta Alfredo', 'Main Course', 249, 12, 4],
    ['Chocolate Brownie', 'Dessert', 149, 8, 3]
  ];

  for (const [name, category, price, stock, limit] of starterItems) {
    const info = addMenu.run(name, category, price);
    addStock.run(info.lastInsertRowid, name, stock, limit);
  }

  const addTable = db.prepare('INSERT INTO tables (table_number, capacity, status) VALUES (?, ?, ?)');
  addTable.run(1, 2, 'available');
  addTable.run(2, 4, 'available');
  addTable.run(3, 4, 'available');
  addTable.run(4, 6, 'available');
}

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// 1. MENU & INVENTORY ROUTES
app.get('/api/menu', (req, res) => {
  const menu = db.prepare(`
    SELECT m.id, m.name, m.category, m.price, i.stock_qty, i.low_stock_limit
    FROM menu_items m
    LEFT JOIN inventory i ON m.id = i.menu_item_id
  `).all();
  res.json(menu);
});

app.get('/api/inventory', (req, res) => {
  const stock = db.prepare('SELECT * FROM inventory').all();
  res.json(stock);
});

app.patch('/api/inventory/:id', (req, res) => {
  const { stock_qty } = req.body;
  if (stock_qty === undefined || stock_qty < 0) {
    return res.status(400).json({ error: 'Valid stock quantity is required' });
  }
  db.prepare('UPDATE inventory SET stock_qty = ? WHERE id = ?').run(stock_qty, req.params.id);
  res.json({ message: 'Inventory updated successfully' });
});

// 2. TABLES & RESERVATIONS ROUTES
app.get('/api/tables', (req, res) => {
  const tables = db.prepare('SELECT * FROM tables ORDER BY table_number ASC').all();
  res.json(tables);
});

app.post('/api/reservations', (req, res) => {
  const { customer_name, phone, table_id, reservation_time, guests } = req.body;

  if (!customer_name || !phone || !table_id || !reservation_time || !guests) {
    return res.status(400).json({ error: 'All reservation fields are required' });
  }

  const table = db.prepare('SELECT * FROM tables WHERE id = ?').get(table_id);
  if (!table) {
    return res.status(404).json({ error: 'Table not found' });
  }
  if (table.status !== 'available') {
    return res.status(400).json({ error: `Table ${table.table_number} is currently ${table.status}` });
  }
  if (guests > table.capacity) {
    return res.status(400).json({ error: `Table ${table.table_number} only seats ${table.capacity} guests` });
  }

  db.prepare(`
    INSERT INTO reservations (customer_name, phone, table_id, reservation_time, guests)
    VALUES (?, ?, ?, ?, ?)
  `).run(customer_name, phone, table_id, reservation_time, guests);

  db.prepare("UPDATE tables SET status = 'reserved' WHERE id = ?").run(table_id);

  res.status(201).json({ message: `Table ${table.table_number} reserved for ${customer_name}` });
});

app.patch('/api/tables/:id/free', (req, res) => {
  db.prepare("UPDATE tables SET status = 'available' WHERE id = ?").run(req.params.id);
  res.json({ message: 'Table marked as available' });
});

// 3. ORDER PLACEMENT & INVENTORY AUTO-UPDATE
app.post('/api/orders', (req, res) => {
  const { customer_name, table_id, items } = req.body;
  // items format: [{ menu_item_id: 1, qty: 2 }]

  if (!customer_name || !items || items.length === 0) {
    return res.status(400).json({ error: 'Customer name and at least one item are required' });
  }

  let totalAmount = 0;
  const summaryParts = [];

  let orderId;

  // Run stock validation and deduction safely in a transaction
  try {
    db.exec('BEGIN');
    for (const item of items) {
      const menuRow = db.prepare(`
        SELECT m.name, m.price, i.stock_qty 
        FROM menu_items m 
        JOIN inventory i ON m.id = i.menu_item_id 
        WHERE m.id = ?
      `).get(item.menu_item_id);

      if (!menuRow) {
        throw new Error(`Menu item ID ${item.menu_item_id} not found`);
      }
      if (menuRow.stock_qty < item.qty) {
        throw new Error(`Not enough stock for ${menuRow.name} (Available: ${menuRow.stock_qty})`);
      }

      // Deduct stock automatically
      db.prepare('UPDATE inventory SET stock_qty = stock_qty - ? WHERE menu_item_id = ?')
        .run(item.qty, item.menu_item_id);

      totalAmount += menuRow.price * item.qty;
      summaryParts.push(`${menuRow.name} x${item.qty}`);
    }

    const info = db.prepare(`
      INSERT INTO orders (table_id, customer_name, items_summary, total_amount)
      VALUES (?, ?, ?, ?)
    `).run(table_id || null, customer_name, summaryParts.join(', '), totalAmount);

    if (table_id) {
      db.prepare("UPDATE tables SET status = 'occupied' WHERE id = ?").run(table_id);
    }

    orderId = Number(info.lastInsertRowid);
    db.exec('COMMIT');

    res.status(201).json({
      message: 'Order placed and inventory updated!',
      orderId,
      totalAmount
    });
  } catch (err) {
    db.exec('ROLLBACK');
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/orders', (req, res) => {
  const orders = db.prepare('SELECT * FROM orders ORDER BY created_at DESC').all();
  res.json(orders);
});

// 4. OPTIONAL REPORTING (Daily Sales & Low Stock Alerts)
app.get('/api/reports', (req, res) => {
  const sales = db.prepare(`
    SELECT COUNT(*) as total_orders, COALESCE(SUM(total_amount), 0) as total_revenue
    FROM orders
  `).get();

  const lowStock = db.prepare(`
    SELECT item_name, stock_qty, low_stock_limit
    FROM inventory
    WHERE stock_qty <= low_stock_limit
  `).all();

  res.json({ sales, lowStock });
});

app.listen(PORT, () => {
  console.log(`Restaurant Management Server running on http://localhost:${PORT}`);
});