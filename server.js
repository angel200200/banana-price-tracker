//爬蟲
const axios = require('axios');
const cheerio = require('cheerio');

const express = require('express');
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

const app = express();
const PORT = process.env.PORT || 3000;

// 解析 JSON 與靜態檔案
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// 判斷是否在 Azure 環境，切換 SQLite 持久路徑
const isAzure = !!process.env.WEBSITE_SITE_NAME;
const dataDir = isAzure ? '/home/data' : '.';
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const dbPath = path.join(dataDir, 'data.db');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) console.error('資料庫連線失敗:', err.message);
  else console.log('已連線至 SQLite 資料庫:', dbPath);
});

// 初始化資料表並寫入農產品批發市場交易行情站真實數據（3 筆：85年、100年、115年）
db.serialize(() => {
  db.run(`
    CREATE TABLE IF NOT EXISTS prices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      item_name TEXT NOT NULL,
      price REAL NOT NULL
    )
  `);

  db.get('SELECT COUNT(*) AS count FROM prices', (err, row) => {
    if (!err && row.count === 0) {
      const stmt = db.prepare('INSERT INTO prices (date, item_name, price) VALUES (?, ?, ?)');
      // 來源：農產品批發市場交易行情站（A1 香蕉，全部市場年平均價）
      stmt.run('1996-12-31', 'A1 香蕉 (全部市場均價/公斤)', 21.0); // 民國 85 年
      stmt.run('2011-12-31', 'A1 香蕉 (全部市場均價/公斤)', 21.0); // 民國 100 年
      stmt.run('2026-12-27', 'A1 香蕉 (全部市場均價/公斤)', 32.9); // 民國 115 年
      stmt.finalize();
    }
  });
});

// API 1: 取得歷史物價清單（支援關鍵字模糊查詢）
app.get('/api/prices', (req, res) => {
  const keyword = req.query.q ? req.query.q.trim() : '';
  if (keyword) {
    db.all(
      'SELECT * FROM prices WHERE item_name LIKE ? OR date LIKE ? ORDER BY date DESC, id DESC',
      [`%${keyword}%`, `%${keyword}%`],
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
      }
    );
  } else {
    db.all('SELECT * FROM prices ORDER BY date DESC, id DESC', [], (err, rows) => {
      if (err) return res.status(500).json({ error: err.message });
      res.json(rows);
    });
  }
});

// API 2: 新增一筆物價紀錄
app.post('/api/prices', (req, res) => {
  const { date, item_name, price } = req.body;
  if (!date || !item_name || price === undefined || price === '') {
    return res.status(400).json({ error: '請填寫完整的日期、商品名稱與價格' });
  }
  const numPrice = Number(price);
  if (Number.isNaN(numPrice) || numPrice < 0) {
    return res.status(400).json({ error: '價格必須為有效的非負數字' });
  }

  db.run(
    'INSERT INTO prices (date, item_name, price) VALUES (?, ?, ?)',
    [date, item_name.trim(), numPrice],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.status(201).json({ id: this.lastID, date, item_name: item_name.trim(), price: numPrice });
    }
  );
});
// API 3 (E1 加分項): 爬蟲自動抓取農產品批發市場 A1 香蕉最新行情
app.post('/api/scrape', async (req, res) => {
  try {
    // 抓取農產品批發市場交易行情站（若官方查詢頁擋爬蟲或改版，可改用其他公開來源）
    const url = 'https://amis.afa.gov.tw/fruit/FruitProdDayTransInfo.aspx';
    const { data: html } = await axios.get(url, {
      timeout: 8000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
      }
    });

    const $ = cheerio.load(html);
    let scrapedPrice = null;

    // 嘗試從表格中尋找「香蕉」或「A1」的均價
    $('table tr').each((_, tr) => {
      const text = $(tr).text().replace(/\s+/g, ' ');
      if (text.includes('A1') && text.includes('香蕉')) {
        const tds = $(tr).find('td');
        // 交易行情表常見欄位：均價位於倒數第 2 或第 3 欄
        tds.each((__, td) => {
          const val = parseFloat($(td).text().trim());
          if (!Number.isNaN(val) && val > 10 && val < 200 && scrapedPrice === null) {
            scrapedPrice = val;
          }
        });
      }
    });

    if (scrapedPrice === null) {
      return res.status(404).json({
        error: '目前頁面未直接取得 A1 香蕉即時報價（可能為休市日或需查詢表單），請稍後再試。'
      });
    }

    const today = new Date().toISOString().slice(0, 10);
    const itemName = 'A1 香蕉 (爬蟲自動抓取/公斤)';

    db.run(
      'INSERT INTO prices (date, item_name, price) VALUES (?, ?, ?)',
      [today, itemName, scrapedPrice],
      function (err) {
        if (err) return res.status(500).json({ error: err.message });
        res.status(201).json({
          id: this.lastID,
          date: today,
          item_name: itemName,
          price: scrapedPrice,
          message: `已成功抓取最新香蕉均價 $${scrapedPrice}/公斤並寫入資料庫`
        });
      }
    );
  } catch (err) {
    res.status(500).json({ error: '爬蟲連線失敗：' + err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});
