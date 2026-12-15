-- 002_sync_menu_with_menu_page.sql
-- Makes the database menu match the Menu page (frontend menuData.js): 86 dishes, 8 categories.
-- Idempotent: existing dishes (matched by name) get price/description/category refreshed and are made
-- available + pre-orderable; missing dishes are inserted. Nothing is deleted.
-- Run once on every database (local + production). Safe to re-run.
SET NOCOUNT ON;
SET XACT_ABORT ON;
BEGIN TRAN;

-- 0) tidy legacy rows so they are refreshed instead of duplicated
UPDATE dbo.Dishes SET dish_name = N'FLUKE SASHIMI DRY MISO'
WHERE dish_name LIKE N'FLUKE SASHIMI DRY%' AND dish_name <> N'FLUKE SASHIMI DRY MISO'
  AND NOT EXISTS (SELECT 1 FROM dbo.Dishes WHERE dish_name = N'FLUKE SASHIMI DRY MISO');
UPDATE dbo.Dishes SET dish_name = N'HOKUSETSU JUNMAI SAKE'
WHERE dish_name = N'HOKUSETSU JUNMAI'
  AND NOT EXISTS (SELECT 1 FROM dbo.Dishes WHERE dish_name = N'HOKUSETSU JUNMAI SAKE');

DECLARE @cats TABLE (category_name NVARCHAR(100) PRIMARY KEY, display_order INT);
INSERT INTO @cats VALUES
  (N'Chef''s Set Menu', 1),
  (N'Sushi & Sashimi', 2),
  (N'Noodle & Rice', 3),
  (N'Signature Dish', 4),
  (N'Seafood', 5),
  (N'Barbecue & Grill', 6),
  (N'Desserts', 7),
  (N'Beverages', 8);

INSERT INTO dbo.MenuCategories (category_name, display_order, is_active)
SELECT c.category_name, c.display_order, 1 FROM @cats c
WHERE NOT EXISTS (SELECT 1 FROM dbo.MenuCategories m WHERE m.category_name = c.category_name);

DECLARE @dishes TABLE (category_name NVARCHAR(100), dish_name NVARCHAR(150), price DECIMAL(12,2), description NVARCHAR(MAX), is_recommended BIT);
INSERT INTO @dishes VALUES
  (N'Chef''s Set Menu', N'WAKABA OMAKASE', 890000, N'6 món · Dưa chuột ngâm rong biển, trứng hấp nấm, sashimi cá hồi, nigiri cá tráp, súp miso và sorbet quýt. Vị thanh, phù hợp cho lần đầu thử omakase.', 0),
  (N'Chef''s Set Menu', N'OMAKASE EXPERIENCE', 1290000, N'5-course set featuring Yellowtail Jalapeno, Toro Tartare, Black Cod, and Dessert', 1),
  (N'Chef''s Set Menu', N'NAGISA OMAKASE', 1690000, N'8 món · Mở đầu với đậu hũ mè và sò điệp sốt ponzu. Tiếp đến là sashimi cá cam, nigiri tôm ngọt, nigiri cá ngừ ngâm tương, cá tuyết nướng miso, súp nghêu và kem trà xanh.', 0),
  (N'Chef''s Set Menu', N'AKARI OMAKASE', 2490000, N'10 món · Đậu hũ yuzu, trứng hấp cua, sashimi cá tráp, sashimi sò điệp, nigiri cá cam, nigiri cá ngừ, lươn nướng, cơm trứng cá hồi, nước dùng dashi và bánh mè đen.', 0),
  (N'Chef''s Set Menu', N'EMPEROR OMAKASE COMBO 8', 3200000, N'11-course master omakase curated live by Chef FUKU with caviar & truffle', 1),
  (N'Chef''s Set Menu', N'TSUKI OMAKASE', 4000000, N'12 món · Rau mùa ngâm dashi, hàu ponzu, trứng hấp nấm, sashimi cá bơn, sashimi cá cam, nigiri tôm ngọt, nigiri bụng cá ngừ, nhum biển trên cơm ấm, Wagyu áp chảo, lươn nướng, súp ngao và flan trà rang.', 0),
  (N'Sushi & Sashimi', N'SAKE NIGIRI', 128000, N'Hai miếng nigiri cá hồi trên cơm trộn giấm, dùng cùng wasabi và gừng ngâm.', 0),
  (N'Sushi & Sashimi', N'YELLOWTAIL JALAPEÑO', 168000, N'thinly sliced yellowtail, yuzu soy sauce, garlic puree, jalapeño', 0),
  (N'Sushi & Sashimi', N'TORO TARTARE WITH CAVIAR', 428000, N'finely chopped fatty tuna with wasabi soy and oscietra caviar', 0),
  (N'Sushi & Sashimi', N'FLUKE SASHIMI DRY MISO', 188000, N'yuzu juice, extra virgin olive oil, dry miso, chives', 0),
  (N'Sushi & Sashimi', N'NEW STYLE SASHIMI', 228000, N'seared sashimi with sesame seeds, chives, ginger, and garlic soy', 0),
  (N'Sushi & Sashimi', N'SALMON NEW STYLE', 168000, N'atlantic salmon, thinly sliced, seared with hot olive oil', 0),
  (N'Sushi & Sashimi', N'BLUEFIN TORO NIGIRI', 350000, N'prime bluefin tuna belly over seasoned akazu sushi rice', 0),
  (N'Sushi & Sashimi', N'SALMON BELLY SASHIMI', 195000, N'melt-in-your-mouth fatty salmon slices with fresh grated wasabi', 0),
  (N'Sushi & Sashimi', N'HAMACHI CARPACCIO', 210000, N'yellowtail sashimi drizzled with white truffle oil and ponzu sauce', 0),
  (N'Sushi & Sashimi', N'HOKKAIDO UNI NIGIRI', 480000, N'fresh sweet sea urchin from Hokkaido wrapped in crisp nori', 0),
  (N'Sushi & Sashimi', N'WAGYU BEEF SASHIMI', 380000, N'thinly sliced A5 Wagyu lightly torched with ponzu and scallions', 0),
  (N'Sushi & Sashimi', N'AMAEBI SWEET SHRIMP', 240000, N'sweet Japanese spot prawns served with deep-fried prawn head', 0),
  (N'Sushi & Sashimi', N'UNAGI DRAGON ROLL', 260000, N'freshwater eel, avocado, cucumber, unagi reduction glaze', 0),
  (N'Sushi & Sashimi', N'SPICY TUNA CRUNCH ROLL', 185000, N'chopped yellowfin tuna, spicy mayo, cucumber, tempura flakes', 0),
  (N'Sushi & Sashimi', N'SPIDER SOFT SHELL CRAB ROLL', 290000, N'crispy soft-shell crab, tobiko, avocado, spicy aioli', 0),
  (N'Sushi & Sashimi', N'HOTATE SCALLOP SASHIMI', 230000, N'sweet Japanese sea scallops infused with yuzu salt and shiso leaf', 0),
  (N'Sushi & Sashimi', N'IKURA GUNKAN', 220000, N'marinated salmon roe bursting with flavor wrapped in nori seaweed', 0),
  (N'Sushi & Sashimi', N'TAKO OCTOPUS SASHIMI', 175000, N'tender poached octopus sliced thin with sweet mustard soy', 0),
  (N'Sushi & Sashimi', N'MADAI RED SNAPPER', 205000, N'Japanese sea bream with sea salt, lemon juice, and shiso leaf', 0),
  (N'Sushi & Sashimi', N'SPICY CALIFORNIA ROLL', 140000, N'Classic sushi roll with crab meat, avocado, tobiko, and a spicy mayo drizzle', 0),
  (N'Noodle & Rice', N'SEAFOOD UDON', 148000, N'thick wheat noodles with assorted seafood in a rich dashi broth', 0),
  (N'Noodle & Rice', N'WAGYU FRIED RICE', 188000, N'wok-charred rice with premium wagyu beef and seasonal vegetables', 0),
  (N'Noodle & Rice', N'LOBSTER FRIED RICE', 260000, N'delicate jasmine rice with butter-poached lobster and garlic', 0),
  (N'Noodle & Rice', N'TRUFFLE WAGYU RAMEN', 220000, N'rich tonkotsu broth, slow-cooked wagyu chashu, black truffle oil', 0),
  (N'Noodle & Rice', N'SNOW CRAB FRIED RICE', 195000, N'fragrant garlic fried rice tossed with fresh snow crab meat', 0),
  (N'Noodle & Rice', N'TEMPURA INANIWA UDON', 175000, N'smooth Akita noodles served with crispy shrimp and vegetable tempura', 0),
  (N'Noodle & Rice', N'UNAGI DONBURI BOWL', 280000, N'grilled freshwater eel glazed with sweet soy reduction over steamy rice', 0),
  (N'Noodle & Rice', N'SPICY MISO SEAFOOD RAMEN', 185000, N'fermented spicy miso broth, prawns, squid, nitamago soft egg', 0),
  (N'Noodle & Rice', N'BÁNH MÌ HỘI AN', 30000, N'Vietnamese Banh Mi sandwich with pork pate, char siu, fresh herbs, cucumber and chilli', 0),
  (N'Noodle & Rice', N'PHỞ BÒ TÁI LĂN HÀ THÀNH', 30000, N'Traditional Hanoi beef noodle soup with sliced beef, scallions, and fresh herbs in rich bone broth', 0),
  (N'Noodle & Rice', N'BÚN CHẢ HÀ NỘI TRUYỀN THỐNG', 30000, N'Hanoi style grilled pork patties with rice vermicelli noodles and fresh herbs in sweet dipping sauce', 0),
  (N'Noodle & Rice', N'CƠM TẤM SÀI GÒN SƯỜN BÌ CHẢ', 30000, N'Saigon broken rice with grilled pork chop, steamed egg loaf, and scallion oil', 0),
  (N'Signature Dish', N'WAGYU TOBAN-YAKI', 680000, N'A5 Wagyu steak roasted on ceramic hot plate with wild mushrooms', 0),
  (N'Signature Dish', N'DUCK BREAST ORANGE MISO', 360000, N'pan-seared duck breast with citrus yuzu miso reduction sauce', 0),
  (N'Signature Dish', N'BÁNH XÈO MIỀN TÂY', 30000, N'Crispy Vietnamese crepe filled with shrimp, pork, bean sprouts, served with mustard leaves', 0),
  (N'Signature Dish', N'GỎI CUỐN TÔM THỊT', 20000, N'Fresh spring rolls with poached prawns, pork belly, herbs and rich peanut dipping sauce', 0),
  (N'Seafood', N'BLACK COD WITH MISO', 450000, N'Saikyo miso-marinated Alaskan black cod, broiled to perfection with sweet ginger sprout', 0),
  (N'Seafood', N'CHILEAN SEA BASS MISO', 480000, N'pan-seared Chilean sea bass in savory yuzu miso reduction', 0),
  (N'Seafood', N'ROCK SHRIMP TEMPURA', 290000, N'crispy rock shrimp tempura tossed in creamy spicy mayo or ponzu butter sauce', 0),
  (N'Seafood', N'ALASKAN KING CRAB LEG', 620000, N'chargrilled Alaskan king crab leg brushed with garlic shiso butter', 0),
  (N'Seafood', N'LOBSTER WASABI PEPPER', 680000, N'whole Maine lobster sautéed with shishito peppers and spicy wasabi sauce', 0),
  (N'Seafood', N'JUMBO PRAWNS GARLIC BUTTER', 320000, N'pan-roasted tiger prawns with crushed garlic, Japanese butter, and sea salt', 0),
  (N'Seafood', N'SOFT SHELL CRAB PONZU', 280000, N'crispy whole soft shell crab served with momiji oroshi and citrus ponzu', 0),
  (N'Seafood', N'HOTATE SCALLOP TOBAN-YAKI', 340000, N'Hokkaido sea scallops roasted on ceramic hot plate with sake, butter, and wild enoki', 0),
  (N'Seafood', N'CHARCOAL SQUID SHIO-YAKI', 220000, N'whole Japanese flying squid grilled over binchotan charcoal with sea salt and lemon', 0),
  (N'Barbecue & Grill', N'KUROBUTA PORK CHOPS', 290000, N'grilled Berkshire pork chops served with spicy mustard ponzu', 0),
  (N'Barbecue & Grill', N'GYUTAN SHIO', 198000, N'Lưỡi bò thái lát, nướng nhanh với muối biển, dùng cùng chanh và hành lá.', 0),
  (N'Barbecue & Grill', N'HARAMI YAKINIKU', 245000, N'Diềm thăn bò ướp sốt tare, nướng xém cạnh và cắt ngang thớ, ăn kèm củ cải bào.', 0),
  (N'Barbecue & Grill', N'YAKITORI CHICKEN SKEWERS', 135000, N'binchotan grilled chicken thighs brushed with house tare sauce', 0),
  (N'Barbecue & Grill', N'TSUKUNE WITH EGG YOLK', 145000, N'minced chicken skewers served with sweet tare glaze and raw egg yolk', 0),
  (N'Barbecue & Grill', N'KING OYSTER MUSHROOM GRILL', 110000, N'thickly sliced king oyster mushrooms brushed with garlic butter soy', 0),
  (N'Barbecue & Grill', N'TEBASAKI CRISPY CHICKEN WINGS', 140000, N'crispy grilled chicken wings coated in sweet garlic pepper glaze', 0),
  (N'Barbecue & Grill', N'JAPANESE SWEET CORN GRILL', 85000, N'sweet corn cob roasted with soy sauce and Hokkaido butter', 0),
  (N'Desserts', N'BENTO BOX CHOCOLATE CAKE', 98000, N'warm chocolate fondant with green tea matcha ice cream', 0),
  (N'Beverages', N'MISO CAPPUCCINO', 118000, N'coffee soil, miso foam, salted caramel ice cream', 0),
  (N'Desserts', N'MATCHA GREEN TEA PARFAIT', 125000, N'layers of matcha gelato, azuki red bean paste, and mochi balls', 0),
  (N'Desserts', N'YUZU CITRUS CHEESECAKE', 110000, N'creamy Japanese cheesecake infused with fragrant yuzu citrus zest', 0),
  (N'Desserts', N'BLACK SESAME CRÈME BRÛLÉE', 105000, N'rich roasted black sesame custard topped with caramelized sugar', 0),
  (N'Desserts', N'TOKYO BANANA CARAMEL TART', 115000, N'caramelized banana tart served with vanilla bean ice cream', 0),
  (N'Desserts', N'SOUFFLÉ FLUFFY PANCAKES', 135000, N'pillow-soft soufflé pancakes served with whipped butter and maple syrup', 0),
  (N'Desserts', N'CHÈ BA MÀU', 20000, N'Vietnamese three-color dessert in a glass with red beans, pandan jelly, and rich coconut milk', 0),
  (N'Desserts', N'BÁNH FLAN DỪA CÀ PHÊ', 20000, N'Silky Vietnamese caramel egg flan served with shaved ice and a drizzle of dark espresso', 0),
  (N'Beverages', N'HOKUSETSU JUNMAI SAKE', 89000, N'Junmai sake with a clean, dry finish.', 0),
  (N'Beverages', N'FUKU HOUSE RED WINE', 168000, N'Smooth house wine with a balanced aroma, suitable for pairing with sushi & grill', 0),
  (N'Beverages', N'FUKU WHITE CHARDONNAY', 175000, N'crisp white wine with notes of green apple, perfect for seafood', 0),
  (N'Beverages', N'FUKU ROSÉ VINTAGE WINE', 190000, N'elegant pink rosé wine with delicate floral aromas', 0),
  (N'Beverages', N'FRESH ORANGE JUICE', 79000, N'freshly squeezed orange juice served chilled, bright and refreshing', 0),
  (N'Beverages', N'YUZU SPARKLING MOCKTAIL', 85000, N'fresh yuzu citrus juice, soda water, mint, and honey', 0),
  (N'Beverages', N'HIBIKI JAPANESE HIGHBALL', 210000, N'Suntory Hibiki Japanese whisky with premium soda and lemon twist', 0),
  (N'Beverages', N'ICED KYOTO MATCHA LATTE', 75000, N'ceremonial grade Kyoto matcha whisked with fresh milk and ice', 0),
  (N'Beverages', N'ASAHI SUPER DRY DRAFT', 69000, N'crisp, dry Japanese draft beer served ice-cold', 0),
  (N'Beverages', N'SAPPORO PREMIUM BEER', 69000, N'smooth amber lager with a refined malt flavor', 0),
  (N'Beverages', N'ORGANIC SENCHA GREEN TEA', 55000, N'steamed Japanese green tea served hot in a traditional clay teapot', 0),
  (N'Beverages', N'CÀ PHÊ TRỨNG HÀ NỘI', 25000, N'Hanoi Egg Coffee with a thick creamy whipped egg yolk layer over dark Robusta espresso', 0),
  (N'Beverages', N'CÀ PHÊ SỮA ĐÁ SÀI GÒN', 20000, N'Classic Saigon iced milk coffee with slow-drip dark coffee and sweetened condensed milk', 0),
  (N'Beverages', N'TRÀ ĐÀO CAM SẢ', 25000, N'Refreshing iced peach and lemongrass tea with fresh orange slices and peach chunks', 0),
  (N'Beverages', N'SPANISH SANGRIA ROJA', 180000, N'Classic Spanish red wine sangria with fresh orange slices, apples, and a hint of cinnamon', 0),
  (N'Chef''s Set Menu', N'SIGNATURE TASTING SET B', 1890000, N'7-course grand Kaiseki set featuring A5 Wagyu, Chilean Sea Bass, and Premium Sake pairing', 0),
  (N'Chef''s Set Menu', N'ROYAL KAISEKI COMBO 6', 2490000, N'9-course luxury tasting menu with Hokkaido Uni, King Crab, and Toro Sashimi', 1),
  (N'Chef''s Set Menu', N'IMPERIAL KAISEKI COMBO 10', 4500000, N'12-course grand feast for royalty including Miyazaki Wagyu, Lobster, and rare Sakes', 1);

-- 1) refresh dishes that already exist
UPDATE d
SET d.category_id    = m.category_id,
    d.price          = x.price,
    d.description    = CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(d.description, N''))), N'') IS NULL THEN x.description ELSE d.description END,
    d.is_available   = 1,
    d.allow_preorder = 1,
    d.is_preorderable = 1,
    d.updated_at     = SYSDATETIME()
FROM dbo.Dishes d
JOIN @dishes x ON x.dish_name = d.dish_name
JOIN dbo.MenuCategories m ON m.category_name = x.category_name;

-- 2) insert the missing ones
INSERT INTO dbo.Dishes (category_id, dish_name, description, price, prep_time_min, is_available, is_recommended, allow_preorder, is_preorderable, created_at)
SELECT m.category_id, x.dish_name, x.description, x.price, 15, 1, x.is_recommended, 1, 1, SYSDATETIME()
FROM @dishes x
JOIN dbo.MenuCategories m ON m.category_name = x.category_name
WHERE NOT EXISTS (SELECT 1 FROM dbo.Dishes d WHERE d.dish_name = x.dish_name);

COMMIT;

SELECT c.category_name, COUNT(*) AS dishes
FROM dbo.Dishes d JOIN dbo.MenuCategories c ON c.category_id = d.category_id
GROUP BY c.category_name, c.display_order ORDER BY c.display_order;
