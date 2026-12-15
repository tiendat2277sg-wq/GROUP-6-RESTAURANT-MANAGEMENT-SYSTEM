import express from 'express';
import pool from '../db.js';
import { analyzeDishImageWithGemini } from '../services/aiService.js';
import { createRateLimiter } from '../middleware/rateLimit.js';

const router = express.Router();

// The endpoint is public and each call costs Gemini quota: cap it per client IP.
const visualSearchLimiter = createRateLimiter({
  name: 'ai-visual-search',
  windowMs: 60 * 1000,
  max: 8,
  message: 'Too many image searches. Please wait a minute and try again.',
});

router.post('/visual-search', visualSearchLimiter, async (req, res) => {
  try {
    const { imageBase64, mimeType = 'image/jpeg', clientMenuList, language } = req.body;

    if (!imageBase64) {
      return res.status(400).json({ success: false, message: 'Image data (imageBase64) is required.' });
    }

    let menuList = clientMenuList;
    if (!Array.isArray(menuList) || menuList.length === 0) {
      try {
        const [rows] = await pool.query(`
          SELECT 
            d.dish_id as id,
            d.dish_name as name,
            c.category_name as category,
            d.price,
            d.description
          FROM dbo.Dishes d
          JOIN dbo.MenuCategories c ON d.category_id = c.category_id
          WHERE d.is_available = 1 AND c.is_active = 1
        `);
        menuList = rows;
      } catch (dbErr) {
        console.warn('Could not query DB for menu list in visual search:', dbErr.message);
        menuList = [];
      }
    }

    const aiResult = await analyzeDishImageWithGemini({
      imageBase64,
      mimeType,
      menuList,
      language: language === 'en' ? 'en' : 'vi'
    });

    res.json({
      success: true,
      data: aiResult
    });
  } catch (error) {
    console.error('Visual Search Route Error:', error.message);
    if (error.code === 'AI_UNAVAILABLE') {
      const en = req.body?.language === 'en';
      return res.status(503).json({
        success: false,
        message: en
          ? 'Image search is temporarily unavailable. Please try again later.'
          : 'Tính năng tìm món bằng ảnh tạm thời không khả dụng. Vui lòng thử lại sau.'
      });
    }
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to analyze image.'
    });
  }
});

export default router;
