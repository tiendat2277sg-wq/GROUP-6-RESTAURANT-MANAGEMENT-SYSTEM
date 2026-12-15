import { useLanguage } from '@/core/i18n/LanguageProvider.jsx';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { motion } from 'framer-motion';
import '../styles/menu.css';
import MenuGrid from '../components/MenuGrid.jsx';
import MenuImagePreview from '../components/MenuImagePreview.jsx';
import MenuSidebar from '../components/MenuSidebar.jsx';
import MenuToolbar from '../components/MenuToolbar.jsx';
import MenuCartDrawer from '../components/MenuCartDrawer.jsx';
import MenuCartFab from '../components/MenuCartFab.jsx';
import { FavoritesSidebar } from '../components/FavoritesSidebar.jsx';
import { MenuCartProvider, useMenuCart } from '../context/MenuCartContext.jsx';
import { MenuFavoritesProvider, useMenuFavorites } from '../context/MenuFavoritesContext.jsx';
import { useTableSession } from '@/features/table-session';
import '@/features/table-session/styles/table-session.css';
import { useSocket } from '@/core/socket/SocketContext.jsx';

import AIDishRecommendations from '../components/AIDishRecommendations.jsx';
import AIVisualSearchModal from '../components/AIVisualSearchModal.jsx';
import MenuPagination from '../components/MenuPagination.jsx';
import { flattenMenuDishes, menuCategories } from '../data/menuData.js';
import omakaseCover from '@/assets/images/menu/omakase-experience-cover.jpg';


import { normalizePrice } from '@/core/utils/formatCurrency';
import { isMenuCustomer } from '../utils/menuCustomer.js';
import { isDishAllowed, isOmakaseAreaName } from '@/features/reservations/utils/omakasePolicy.js';

function filterDishes(dishes, searchTerm, translateLabel) {
  const query = searchTerm.trim().toLowerCase();
  if (!query) return dishes;
  return dishes.filter((dish) => [dish.name, translateLabel(dish.name)].some(name => name.toLowerCase().includes(query)));
}

function sortDishes(dishes, sortOrder, selectedCategory) {
  const next = [...dishes];

  if (sortOrder === 'price-asc') {
    next.sort((a, b) => normalizePrice(a.price) - normalizePrice(b.price));
    return next;
  }

  if (sortOrder === 'price-desc') {
    next.sort((a, b) => normalizePrice(b.price) - normalizePrice(a.price));
    return next;
  }

  if (selectedCategory === 'all') {
    next.sort((a, b) => a.name.localeCompare(b.name));
  }

  return next;
}

function MenuPageContent({ isAuthenticated, currentUser }) {
  const { translateLabel } = useLanguage();
  const [searchParams] = useSearchParams();
  const {
    session: tableSession,
    bindFromQuery,
    loading: tableSessionLoading,
    error: tableSessionError,
    hasActiveSession,
  } = useTableSession();
  const [selectedCategory, setSelectedCategory] = useState(() => searchParams.get('experience') === 'omakase' ? 'omakase' : 'all');
  const [searchTerm, setSearchTerm] = useState('');
  const [sortOrder, setSortOrder] = useState(() => searchParams.get('experience') === 'omakase' ? 'price-asc' : 'default');
  const [contentPhase, setContentPhase] = useState('visible');
  const [previewDish, setPreviewDish] = useState(null);
  const [heroVisible, setHeroVisible] = useState(false);
  const heroRef = useRef(null);
  const cartFabRef = useRef(null);
  const pendingCategoryRef = useRef(null);
  const isTransitioningRef = useRef(false);
  const [apiDishes, setApiDishes] = useState([]);
  const [_isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [_isSendingOrder, setIsSendingOrder] = useState(false);
  const [isVisualSearchOpen, setIsVisualSearchOpen] = useState(false);
  const { socket } = useSocket();


  const fetchMenu = useCallback(() => {
    fetch('/api/menu')
      .then(r => r.json())
      .then(res => {
        if (res.success && Array.isArray(res.data)) {
          setApiDishes(res.data);
        }
      })
      .catch(err => console.error('Failed to fetch menu:', err));
  }, []);

  useEffect(() => {
    fetchMenu();
  }, [fetchMenu]);

  useEffect(() => {
    if (!socket) return;
    socket.on('menu:updated', fetchMenu);
    return () => {
      socket.off('menu:updated', fetchMenu);
    };
  }, [socket, fetchMenu]);

  const { items, addItem, setQuantity, isDrawerOpen, clearCart, totalQuantity: _totalQuantity, subtotal: _subtotal, openDrawer: _openDrawer } = useMenuCart();
  const { toggleFavorite, isFavorite } = useMenuFavorites();
  // + button is available to every visitor: with a table QR session the cart
  // sends orders to the kitchen, otherwise it becomes a pre-order for a reservation.
  const canAddToCart = true;
  const hasActiveDiningSession = Boolean(hasActiveSession && tableSession?.session_status === 'Active');
  const isOmakaseTable = isOmakaseAreaName(tableSession?.area_name);
  // Bookmark button shows for any logged-in customer (no QR required)
  const isCustomer = isMenuCustomer(isAuthenticated, currentUser);

  const handleBookmark = useCallback((dish) => {
    toggleFavorite(dish);
  }, [toggleFavorite]);

  const _handleSendToKitchen = async () => {
    if (!tableSession?.session_id || items.length === 0) return;
    setIsSendingOrder(true);
    try {
      const res = await fetch('/api/public/qr-order/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(tableSession?.token ? { 'X-Table-Token': tableSession.token } : {}) },
        body: JSON.stringify({
          sessionId: tableSession.session_id,
          cartItems: items
        })
      });
      const data = await res.json();
      if (data.success) {
        clearCart();
        setIsHistoryOpen(true);
      } else {
        alert(translateLabel(data.message || 'Failed to send order'));
      }
    } catch (err) {
      alert('Network error while sending order');
    } finally {
      setIsSendingOrder(false);
    }
  };

  const allDishes = useMemo(
    () =>
      flattenMenuDishes(menuCategories).filter(
        (dish) => dish.type !== 'chef-set' && !['chefs-set-menu', 'omakase'].includes(dish.categoryId)
      ),
    []
  );

  const activeCategory = useMemo(
    () => menuCategories.find((category) => category.id === selectedCategory) ?? null,
    [selectedCategory]
  );

  const selectedCategoryLabel = useMemo(() => {
    if (selectedCategory === 'all') return 'ALL MENU';
    return activeCategory?.name.toUpperCase() ?? '';
  }, [selectedCategory, activeCategory]);

  const visibleCategories = useMemo(() => {
    if (!hasActiveDiningSession) return menuCategories;
    return isOmakaseTable
      ? menuCategories.filter((category) => ['omakase', 'beverages', 'desserts'].includes(category.id))
      : menuCategories.filter((category) => category.id !== 'omakase');
  }, [hasActiveDiningSession, isOmakaseTable]);

  useEffect(() => {
    if (!hasActiveDiningSession) return;
    const allowed = new Set(visibleCategories.map((category) => category.id));
    if (selectedCategory !== 'all' && !allowed.has(selectedCategory)) {
      setSelectedCategory(visibleCategories[0]?.id || 'all');
    }
  }, [hasActiveDiningSession, visibleCategories, selectedCategory]);

  const baseDishes = useMemo(() => {
    let items = [];
    if (selectedCategory === 'all') {
      items = allDishes;
    } else {
      items = activeCategory?.items.map((item) => ({
        ...item,
        categoryId: activeCategory.id,
        categoryName: activeCategory.name,
      })) ?? [];
    }

    // A live Omakase counter menu is limited to Omakase sets, beverages and desserts. Regular
    // tables can order the regular menu but never Omakase sets.
    if (hasActiveDiningSession) {
      items = isOmakaseTable
        ? items.filter((dish) => ['omakase', 'beverages', 'desserts'].includes(dish.categoryId))
        : items.filter((dish) => dish.categoryId !== 'omakase');
    }

    // Merge API data
    if (apiDishes.length > 0) {
      return items.map(item => {
        const liveDish = apiDishes.find(d => d.name === item.name);
        if (liveDish) {
          return {
            ...item,
            dish_id: liveDish.dish_id,
            price: liveDish.price,
            description: liveDish.description || item.description,
            is_available: liveDish.is_available
          };
        }
        return item;
      });
    }
    return items;
  }, [selectedCategory, allDishes, activeCategory, apiDishes, hasActiveDiningSession, isOmakaseTable]);

  const visibleDishes = useMemo(() => {
    const filtered = filterDishes(baseDishes, searchTerm, translateLabel);
    return sortDishes(filtered, sortOrder, selectedCategory);
  }, [baseDishes, searchTerm, sortOrder, selectedCategory, translateLabel]);

  const ITEMS_PER_PAGE = 9;
  const [currentPage, setCurrentPage] = useState(1);
  const catalogRef = useRef(null);
  const filterRef = useRef(null);

  useEffect(() => {
    setCurrentPage(1);
  }, [selectedCategory, searchTerm, sortOrder]);

  const totalPages = useMemo(() => {
    return Math.ceil(visibleDishes.length / ITEMS_PER_PAGE) || 1;
  }, [visibleDishes]);

  const paginatedDishes = useMemo(() => {
    const start = (currentPage - 1) * ITEMS_PER_PAGE;
    return visibleDishes.slice(start, start + ITEMS_PER_PAGE);
  }, [visibleDishes, currentPage]);

  const handlePageChange = useCallback((page) => {
    setCurrentPage(page);
    filterRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);


  const gridLayoutVariant =
    ['chefs-set-menu', 'omakase'].includes(selectedCategory) ? 'set-cards' : 'grid';

  const contentKey = `${selectedCategory}-${searchTerm}-${sortOrder}-p${currentPage}`;


  const handleCategorySelect = useCallback((categoryId) => {
    if (isTransitioningRef.current || categoryId === selectedCategory) return;

    isTransitioningRef.current = true;
    pendingCategoryRef.current = categoryId;
    setContentPhase('leaving');

    window.setTimeout(() => {
      setSelectedCategory(pendingCategoryRef.current);
      setContentPhase('entering');

      window.requestAnimationFrame(() => {
        setContentPhase('visible');
        isTransitioningRef.current = false;
      });
    }, 280);
  }, [selectedCategory]);

  const handleReserve = () => {
    window.location.href = '/#reserve';
  };

  // Omakase sets are only orderable from a live Omakase counter session; in the public menu
  // browser (and the recommendation / image-search panels) they are view-only.
  const isOmakaseOrderBlocked = useCallback(
    (dish) => dish?.categoryId === 'omakase' && !(hasActiveDiningSession && isOmakaseTable),
    [hasActiveDiningSession, isOmakaseTable]
  );

  const handleAddToCart = useCallback(
    (dish) => {
      if (dish?.categoryId === 'omakase' && !(hasActiveDiningSession && isOmakaseTable)) return;
      if (hasActiveDiningSession && !isDishAllowed({
        ...dish,
        category_name: dish?.categoryName || dish?.category_name,
      }, isOmakaseTable, { allowOmakaseSet: true })) return;
      addItem({
        id: dish.id,
        dish_id: dish.dish_id,
        name: dish.name,
        price: dish.price,
        image: dish.image,
        category: dish.categoryName || dish.category_name || '',
      });
    },
    [addItem, hasActiveDiningSession, isOmakaseTable]
  );

  const previousSessionIdRef = useRef(tableSession?.session_id || null);
  useEffect(() => {
    const nextSessionId = tableSession?.session_id || null;
    if (previousSessionIdRef.current !== nextSessionId) clearCart();
    previousSessionIdRef.current = nextSessionId;
  }, [tableSession?.session_id, clearCart]);

  useEffect(() => {
    if (!hasActiveDiningSession || apiDishes.length === 0) return;
    for (const item of items) {
      const liveDish = apiDishes.find((dish) =>
        String(dish.dish_id || dish.id) === String(item.dish_id || item.id)
        || String(dish.dish_name || dish.name).toLowerCase() === String(item.name || '').toLowerCase()
      );
      const candidate = {
        ...item,
        category_name: item.category_name || item.category || liveDish?.category_name || liveDish?.category || '',
      };
      if (!isDishAllowed(candidate, isOmakaseTable, { allowOmakaseSet: true })) {
        setQuantity(item.id, 0);
      }
    }
  }, [hasActiveDiningSession, isOmakaseTable, apiDishes, items, setQuantity]);

  useEffect(() => {
    const tableId = searchParams.get('table_id');
    const sessionId = searchParams.get('session_token') || searchParams.get('session_id');
    if (!tableId || !sessionId) return;

    bindFromQuery({ tableId, sessionId });
  }, [searchParams, bindFromQuery]);

  useEffect(() => {
    const heroEl = heroRef.current;
    if (!heroEl) return undefined;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) setHeroVisible(true);
      },
      { threshold: 0.2 }
    );

    observer.observe(heroEl);
    return () => observer.disconnect();
  }, []);

  const showEmptyState = visibleDishes.length === 0;

  return (
    <div className={`menu-page${isDrawerOpen ? ' menu-page--cart-open' : ''}`}>
      <MenuCartDrawer />

      <div className="menu-body flex flex-col lg:flex-row">
        <MenuSidebar
          categories={visibleCategories}
          selectedCategory={selectedCategory}
          onSelectCategory={handleCategorySelect}
          onReserve={handleReserve}
        />

        <main className="menu-main">
          <section
            ref={heroRef}
            className={`menu-hero${heroVisible ? ' menu-hero--visible' : ''}`}
            aria-labelledby="menu-hero-title"
          >
            <div className="menu-hero__image-wrap">
              <img src={omakaseCover} alt={translateLabel("Cua, tôm hùm và trứng cá hồi trên bàn nguyên liệu omakase")} />
            </div>
            <div className="menu-hero__content">
              <p className="menu-hero__eyebrow">{translateLabel("FUKU · THỰC ĐƠN THEO MÙA")}</p>
              <h1 className="menu-hero__title" id="menu-hero-title">
                Omakase
              </h1>
              <p className="menu-hero__desc">
                {translateLabel("Chọn suất omakase theo số món và ngân sách của bạn. Giá tính cho một khách. Thành phần có thể thay đổi theo nguyên liệu trong ngày.")}
              </p>
              {tableSessionError && !tableSessionLoading ? (
                <div
                  className="menu-session-banner menu-session-banner--error"
                  role="status"
                >
                  {tableSessionError}
                </div>
              ) : null}
              {hasActiveSession && tableSession ? (
                <div className="menu-session-banner" role="status" style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                  <span className="menu-session-banner__table" style={{ display: 'flex', alignItems: 'center' }}>
                    {translateLabel("Table")} {tableSession.table_number || tableSession.table_id}
                    {tableSession.table_status && (
                      <motion.span
                        layoutId="customer-table-status"
                        transition={{ type: "spring", stiffness: 300, damping: 22 }}
                        className={`menu-session-banner__status menu-session-banner__status--${tableSession.table_status.toLowerCase()}`}
                        style={{
                          marginLeft: '8px',
                          padding: '2px 8px',
                          borderRadius: '6px',
                          fontSize: '11px',
                          fontWeight: 'bold',
                          letterSpacing: '0.05em',
                          textTransform: 'uppercase',
                          backgroundColor: tableSession.table_status.toLowerCase() === 'cleaning' ? '#faf5ff' : '#fffbeb',
                          color: tableSession.table_status.toLowerCase() === 'cleaning' ? '#7c3aed' : '#d97706',
                          border: tableSession.table_status.toLowerCase() === 'cleaning' ? '1px solid #d8b4fe' : '1px solid #fde68a',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                        }}
                      >
                        <span className="relative flex h-1.5 w-1.5">
                          <span className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${tableSession.table_status.toLowerCase() === 'cleaning' ? 'bg-purple-400' : 'bg-amber-400'}`}></span>
                          <span className={`relative inline-flex rounded-full h-1.5 w-1.5 ${tableSession.table_status.toLowerCase() === 'cleaning' ? 'bg-purple-500' : 'bg-amber-500'}`}></span>
                        </span>
                        {tableSession.table_status}
                      </motion.span>
                    )}
                  </span>
                  <span className="menu-session-banner__session">
                    {translateLabel("Session #")}{tableSession.session_id}
                  </span>
                </div>
              ) : null}
            </div>
          </section>

          <div className="menu-catalog" ref={catalogRef}>
            <AIDishRecommendations
              recommendedDishes={baseDishes}
              canAddToCart={canAddToCart}
              isDineInOnly={isOmakaseOrderBlocked}
              onAddToCart={handleAddToCart}
              onOpenVisualSearch={() => setIsVisualSearchOpen(true)}
              onPreviewImage={setPreviewDish}
            />

            <AIVisualSearchModal
              isOpen={isVisualSearchOpen}
              onClose={() => setIsVisualSearchOpen(false)}
              menuDishes={baseDishes}
              onPreviewImage={setPreviewDish}
              canAddToCart={canAddToCart}
              isDineInOnly={isOmakaseOrderBlocked}
              onAddToCart={handleAddToCart}
            />

            <div ref={filterRef} style={{ scrollMarginTop: '100px' }}>
              <MenuToolbar
                searchTerm={searchTerm}
                onSearchChange={setSearchTerm}
                sortOrder={sortOrder}
                onSortChange={setSortOrder}
                resultCount={visibleDishes.length}
              />
            </div>


            <div
              className={`menu-catalog__content menu-catalog__content--${contentPhase}`}
              aria-live="polite"
            >
              {showEmptyState ? (
                <div className="menu-empty menu-content-panel" key={contentKey}>
                  <header className="menu-results-header">
                    <span className="menu-results-header__count">{translateLabel("0 DISHES")}</span>
                    <h2 className="menu-results-header__title">{translateLabel(selectedCategoryLabel)}</h2>
                  </header>
                  <p className="menu-empty__title">{translateLabel("No dishes found.")}</p>
                  <p className="menu-empty__hint">
                    {translateLabel("Try another search term or browse a different category.")}
                  </p>
                </div>
              ) : (
                <div className="menu-results menu-content-panel" key={contentKey}>
                  <header className="menu-results-header">
                    <span className="menu-results-header__count">
                      {visibleDishes.length} {translateLabel("DISHES (PAGE")} {currentPage} {translateLabel("OF")} {totalPages})
                    </span>
                    <h2 className="menu-results-header__title">{translateLabel(selectedCategoryLabel)}</h2>
                  </header>

                  <MenuGrid
                    dishes={paginatedDishes}
                    layoutVariant={gridLayoutVariant}
                    onPreviewImage={setPreviewDish}
                    canAddToCart={canAddToCart}
                    allowOmakaseSet={hasActiveDiningSession && isOmakaseTable}
                    omakaseView={selectedCategory === 'omakase'}
                    onAddToCart={handleAddToCart}
                    cartFabRef={cartFabRef}
                    isCustomer={isCustomer}
                    onBookmark={handleBookmark}
                    isFavorite={isFavorite}
                  />

                  {/* Apple Style Fluid Spring Pagination */}
                  <MenuPagination
                    currentPage={currentPage}
                    totalPages={totalPages}
                    onPageChange={handlePageChange}
                  />
                </div>
              )}
            </div>
          </div>

        </main>
      </div>

      {canAddToCart ? (
        <div className="fixed bottom-0 w-full z-50 lg:static lg:w-auto flex justify-center lg:block bg-white lg:bg-transparent shadow-t-lg lg:shadow-none p-4 lg:p-0">
          <MenuCartFab ref={cartFabRef} />
        </div>
      ) : null}

      <FavoritesSidebar onPreviewImage={setPreviewDish} />
      <MenuImagePreview dish={previewDish} onClose={() => setPreviewDish(null)} />

    </div>
  );
}

function Menu({ isAuthenticated = false, currentUser = null }) {
  return (
    <MenuFavoritesProvider currentUser={currentUser}>
      <MenuCartProvider>
        <MenuPageContent isAuthenticated={isAuthenticated} currentUser={currentUser} />
      </MenuCartProvider>
    </MenuFavoritesProvider>
  );
}

export default Menu;
