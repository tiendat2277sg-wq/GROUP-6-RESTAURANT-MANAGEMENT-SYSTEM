import { useLanguage } from '@/core/i18n/LanguageProvider.jsx';
import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { CalendarCheck, CalendarX, XCircle, ShoppingBag, Wallet, Gem, Calendar, ChevronDown, ArrowRight, History, X, ChevronRight, UtensilsCrossed } from 'lucide-react';
import StatCard from './StatCard';
import { ExpenditureTrendChart, OrderCategoryChart } from './DashboardCharts';
import {
  getCustomerDashboardSummary,
  getCustomerExpenditureTrend,
  getCustomerOrdersByCategory,
  getCustomerRecentActivity,
  getCustomerRecentActivityAll,
  getActivityItems,
  getCustomerDetailedItemsByCategory,
} from '../services/profileApi';
import { useAuth } from '@/features/auth/context/AuthContext';
import { useUserProfile } from '../hooks/useUserProfile';
import { Link } from 'react-router-dom';
import { format, isSameDay, isValid } from "date-fns";
import DashboardDateRangePicker from "@/features/manager-dashboard/components/shared/DashboardDateRangePicker.jsx";
import { imagePathMap } from "@/features/menu/data/menuAssets.js";
import { useSocket } from "@/core/socket/SocketContext.jsx";

function StatCardSkeleton() {
  return (
    <div className="rounded-2xl bg-white p-5 shadow-sm border border-gray-100 animate-pulse">
      <div className="flex items-center gap-4 mb-4">
        <div className="h-14 w-14 rounded-full bg-gray-100" />
        <div className="flex flex-col gap-2">
          <div className="h-7 w-24 rounded bg-gray-100" />
          <div className="h-4 w-32 rounded bg-gray-100" />
        </div>
      </div>
      <div className="h-4 w-20 rounded bg-gray-100" />
    </div>
  );
}

function ChartSkeleton({ type = 'area' }) {
  return (
    <div className="rounded-2xl bg-white p-5 shadow-sm border border-gray-100 animate-pulse h-full w-full flex items-end justify-center gap-2">
      {type === 'area'
        ? [40, 60, 35, 70, 50, 80, 65].map((h, i) => (
          <div key={i} className="flex-1 rounded-t bg-gray-100" style={{ height: `${h}%` }} />
        ))
        : <div className="w-48 h-48 rounded-full border-[20px] border-gray-100 mx-auto self-center" />
      }
    </div>
  );
}

// ── Helpers ──────────────────────────────────────────────────────────────────
const STATUS_META = {
  Completed:          { vi: 'Hoàn tất',          en: 'Completed',        tone: 'success' },
  Paid:               { vi: 'Đã thanh toán',     en: 'Paid',             tone: 'success' },
  Served:             { vi: 'Đã phục vụ',        en: 'Served',           tone: 'success' },
  Open:               { vi: 'Đang phục vụ',      en: 'In progress',      tone: 'active' },
  Pending:            { vi: 'Đang xử lý',        en: 'Processing',       tone: 'pending' },
  Preparing:          { vi: 'Đang chuẩn bị',     en: 'Preparing',        tone: 'active' },
  Dining:             { vi: 'Đang dùng bữa',     en: 'Dining',           tone: 'active' },
  'Await Check-in':   { vi: 'Chờ nhận bàn',      en: 'Awaiting arrival', tone: 'info' },
  Confirmed:          { vi: 'Đã xác nhận',       en: 'Confirmed',        tone: 'info' },
  'Awaiting Deposit': { vi: 'Chờ đặt cọc',       en: 'Awaiting deposit', tone: 'pending' },
  'Pending Payment':  { vi: 'Chờ thanh toán',    en: 'Awaiting payment', tone: 'pending' },
  Unpaid:             { vi: 'Chưa thanh toán',   en: 'Unpaid',           tone: 'pending' },
  Cancelled:          { vi: 'Đã huỷ',            en: 'Cancelled',        tone: 'danger' },
  'No Show':          { vi: 'Không đến',         en: 'No-show',          tone: 'danger' },
  Failed:             { vi: 'Thất bại',          en: 'Failed',           tone: 'danger' },
};
const TONE_CLASSES = {
  success: 'fk-status--success',
  active:  'fk-status--active',
  info:    'fk-status--info',
  pending: 'fk-status--pending',
  danger:  'fk-status--danger',
};
function statusInfo(s, language, createdAt) {
  // Đơn còn "Open" nhưng đã tạo từ hơn 12 giờ trước => bữa ăn đã kết thúc, đơn chưa được đóng/thanh toán.
  if (s === 'Open' && createdAt) {
    const t = new Date(createdAt).getTime();
    if (Number.isFinite(t) && Date.now() - t > 12 * 3600 * 1000) {
      return { label: language === 'en' ? 'Not settled' : 'Chưa tất toán', cls: TONE_CLASSES.pending };
    }
  }
  const m = STATUS_META[s];
  if (!m) return { label: s || '—', cls: TONE_CLASSES.pending };
  return { label: language === 'en' ? m.en : m.vi, cls: TONE_CLASSES[m.tone] };
}
function isFailedStatus(s) { return s === 'Cancelled' || s === 'No Show' || s === 'Failed'; }
function fmtVND(amount) { return `${Math.round(amount || 0).toLocaleString('vi-VN')} VND`; }
function fmtDate(d, language = 'vi') {
  if (!d) return '';
  const parsed = new Date(d);
  if (!isValid(parsed)) return '';
  return language === 'en' ? format(parsed, 'MMM d, yyyy · h:mm a') : format(parsed, 'dd/MM/yyyy · HH:mm');
}
function fmtMonth(d, language = 'vi') {
  return language === 'en' ? format(d, 'MMMM yyyy') : `Tháng ${format(d, 'M')}, ${format(d, 'yyyy')}`;
}

// ── Skeleton Components ───────────────────────────────────────────────────────
function ItemSkeleton() {
  return (
    <div className="animate-pulse flex items-center gap-3 p-3">
      <div className="w-10 h-10 rounded-xl bg-gray-100 flex-none"/>
      <div className="flex-1 flex flex-col gap-1.5">
        <div className="h-4 w-32 rounded bg-gray-100"/>
        <div className="h-3 w-48 rounded bg-gray-100"/>
      </div>
      <div className="h-4 w-20 rounded bg-gray-100"/>
    </div>
  );
}
function DishSkeletonRow() {
  return (
    <div className="animate-pulse flex items-center gap-3 py-2.5 px-3">
      <div className="w-8 h-8 rounded-lg bg-gray-100 flex-none"/>
      <div className="flex-1 flex flex-col gap-1">
        <div className="h-3.5 w-28 rounded bg-gray-100"/>
        <div className="h-3 w-16 rounded bg-gray-100"/>
      </div>
      <div className="h-3.5 w-20 rounded bg-gray-100"/>
    </div>
  );
}
function DashboardSkeleton() {
  return (
    <div className="h-full flex flex-col overflow-hidden p-4 gap-4 bg-[#f3f4f6]">
      <div className="flex items-center justify-between flex-none">
        <div className="h-8 w-1/3 rounded bg-gray-100 animate-pulse"></div>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-5 flex-none">
        {[1, 2, 3, 4].map(i => <StatCardSkeleton key={i} />)}
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-5 gap-5 flex-[2] min-h-0">
        <div className="col-span-1 xl:col-span-2"><ChartSkeleton type="pie" /></div>
        <div className="col-span-1 xl:col-span-3"><ChartSkeleton type="area" /></div>
      </div>
    </div>
  );
}

// ── Orders Summary Category Details Modal (Apple-style right-slide full page overlay) ────
function OrdersSummaryCategoryDetailsModal({ userId, dateFilter, category, onClose }) {
  const { translateLabel, language } = useLanguage();
  const isOpen = category !== null;
  const [activeCategory, setActiveCategory] = useState(null);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const panelRef = useRef(null);

  // Sync internal activeCategory only when a category is selected
  useEffect(() => {
    if (category) {
      setActiveCategory(category);
    }
  }, [category]);

  // Click outside to close, ignoring clicks on the orders summary container
  useEffect(() => {
    const handleClickOutside = (e) => {
      if (panelRef.current && !panelRef.current.contains(e.target)) {
        if (!e.target.closest('.orders-summary-container')) {
          onClose();
        }
      }
    };
    if (isOpen) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [isOpen, onClose]);

  // Fetch items whenever activeCategory or dateFilter changes
  useEffect(() => {
    if (!activeCategory || !isOpen) return;
    const loadItems = async () => {
      try {
        setLoading(true);
        setError(null);
        const res = await getCustomerDetailedItemsByCategory(userId, activeCategory, dateFilter.startDate, dateFilter.endDate);
        setItems(res?.items || []);
      } catch {
        setError('Could not load detailed category breakdown.');
      } finally {
        setLoading(false);
      }
    };
    loadItems();
  }, [userId, activeCategory, dateFilter, isOpen]);

  const totalAmount = useMemo(() => {
    return items.reduce((sum, item) => sum + (item.subtotal || 0), 0);
  }, [items]);

  const totalQty = useMemo(() => {
    return items.reduce((sum, item) => sum + (item.quantity || 0), 0);
  }, [items]);

  return (
    <motion.div
      ref={panelRef}
      className="fixed top-0 right-0 bottom-0 z-[200] w-full max-w-lg shadow-2xl flex flex-col fk-history"
      initial={{ x: '100%' }}
      animate={{ x: isOpen ? 0 : '100%' }}
      transition={{ type: 'spring', stiffness: 300, damping: 32 }}
    >
      <div className="fk-history__head">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <span className="fk-history__badge"><ShoppingBag size={18} /></span>
          <div className="fk-history__titles">
            <div className="h-7 overflow-hidden relative min-w-[120px]">
              <AnimatePresence mode="wait">
                <motion.h2
                  key={activeCategory}
                  initial={{ opacity: 0, y: -8 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 8 }}
                  transition={{ duration: 0.15 }}
                  className="fk-history__title-anim"
                >
                  {translateLabel(activeCategory || 'Category')}
                </motion.h2>
              </AnimatePresence>
            </div>
            <p>{translateLabel("Purchased items breakdown (")}{translateLabel(dateFilter.label)})</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="fk-history__close"
          aria-label={translateLabel("Close")}
        >
          <X size={18} />
        </button>
      </div>

      <div className="fk-history__body relative">
        <AnimatePresence mode="wait">
          {loading ? (
            <motion.div
              key="loading"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="flex flex-col gap-1"
            >
              {[1,2,3,4,5].map(k => <ItemSkeleton key={k}/>)}
            </motion.div>
          ) : error ? (
            <motion.div
              key="error"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="py-12 text-center text-sm text-red-500"
            >
              {error}
            </motion.div>
          ) : items.length === 0 ? (
            <motion.div
              key="empty"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="flex flex-col items-center justify-center py-12 text-gray-400 gap-2"
            >
              <ShoppingBag size={32} className="opacity-30" />
              <p className="text-sm">{translateLabel("No items found under this category")}</p>
            </motion.div>
          ) : (
            <motion.div
              key={activeCategory}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              transition={{ duration: 0.2 }}
              className="flex flex-col gap-2"
            >
              {items.map((d, idx) => (
                <div
                  key={`${d.dish_id}-${idx}`}
                  className="fk-dish fk-dish--card"
                >
                  <div className="flex-1 min-w-0">
                    <p className="fk-dish__name">{d.dish_name}</p>
                    <p className="fk-dish__cat">{fmtDate(d.created_at, language)}</p>
                  </div>
                  <div className="text-right flex-none">
                    <p className="fk-dish__price">{fmtVND(d.subtotal)}</p>
                    <p className="fk-dish__qty">× {d.quantity}</p>
                  </div>
                </div>
              ))}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </motion.div>
  );
}

// ── Activity Item Row (expandable) ────────────────────────────────────────────
function ActivityItemRow({ item, userId }) {
  const { translateLabel, language } = useLanguage();
  const [expanded, setExpanded] = useState(false);
  const [dishes, setDishes] = useState(null);
  const [loading, setLoading] = useState(false);
  const [meta, setMeta] = useState(null);
  const canExpand = item.item_count > 0;
  const isReservation = item.type === 'reservation';

  const handleExpand = useCallback(async () => {
    const next = !expanded;
    setExpanded(next);
    if (next && dishes === null && canExpand) {
      setLoading(true);
      try {
        const res = await getActivityItems(userId, item.type, item.id);
        setDishes(res?.items || []);
        setMeta(res?.meta || null);
      } catch { setDishes([]); }
      finally { setLoading(false); }
    }
  }, [expanded, dishes, userId, item, canExpand]);

  return (
    <div className={`fk-activity ${expanded ? 'is-expanded' : ''}`}>
      <button
        type="button"
        onClick={canExpand ? handleExpand : undefined}
        className={`fk-activity__row ${canExpand ? 'is-clickable' : ''}`}
      >
        {(() => {
          const failed = isFailedStatus(item.status);
          const kind = failed ? 'is-failed' : (isReservation ? 'is-reservation' : 'is-order');
          return (
            <span className={`fk-activity__icon ${kind}`}>
              {failed
                ? (isReservation ? <CalendarX size={18} /> : <XCircle size={18} />)
                : (isReservation ? <CalendarCheck size={18} /> : <ShoppingBag size={18} />)}
            </span>
          );
        })()}
        <span className="fk-activity__main">
          <span className="fk-activity__title">
            <span className="fk-activity__name">
              {translateLabel(isReservation ? 'Reservation' : 'Order')} <span className="fk-activity__id">#{item.id}</span>
            </span>
            {item.source === 'Walk-in' && (
              <span className="fk-activity__tag">{translateLabel("Walk-in")}</span>
            )}
          </span>
          <span className="fk-activity__meta">
            {item.table_number && <span className="fk-activity__table">{translateLabel("Table")} {item.table_number}</span>}
            <span>{fmtDate(item.created_at, language)}</span>
          </span>
        </span>
        <span className="fk-activity__side">
          <span className="fk-activity__amount">{fmtVND(item.amount)}</span>
          {(() => { const st = statusInfo(item.status, language, item.created_at); return (
            <span className={`fk-status ${st.cls}`}><i aria-hidden="true" />{st.label}</span>
          ); })()}
        </span>
        <span className="fk-activity__chev">
          {canExpand && (
            <motion.span style={{ display: 'inline-flex' }} animate={{ rotate: expanded ? 90 : 0 }} transition={{ duration: 0.2 }}>
              <ChevronRight size={16} />
            </motion.span>
          )}
        </span>
      </button>

      <AnimatePresence>
        {expanded && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ type: 'spring', stiffness: 350, damping: 35 }}
            className="overflow-hidden"
          >
            <div className="fk-activity__detail">
              {meta && isReservation && (
                <div className="fk-activity__detail-meta">
                  {meta.reservation_start_at && <span><Calendar size={13} /> {fmtDate(meta.reservation_start_at, language)}</span>}
                  {meta.guest_count && <span>{meta.guest_count} {translateLabel("guests")}</span>}
                  {meta.table_number && <span>{translateLabel("Table")} {meta.table_number}</span>}
                </div>
              )}
              {loading && <div className="divide-y divide-gray-50">{[1,2,3].map(k => <DishSkeletonRow key={k}/>)}</div>}
              {!loading && dishes && dishes.length > 0 && (
                <div className="divide-y divide-gray-50">
                  {dishes.map((d, idx) => {
                    const resolvedImg = (d.image_url && imagePathMap[d.image_url]) 
                      ? imagePathMap[d.image_url] 
                      : (d.image_url && (d.image_url.startsWith('http://') || d.image_url.startsWith('https://') || d.image_url.startsWith('/api') || d.image_url.startsWith('/uploads'))) 
                        ? d.image_url 
                        : null;
                    return (
                      <motion.div
                        key={d.order_item_id}
                        initial={{ opacity: 0, x: -8 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: idx * 0.04 }}
                        className="fk-dish"
                      >
                        {resolvedImg ? (
                          <img src={resolvedImg} alt={d.dish_name} className="fk-dish__img" />
                        ) : (
                          <div className="fk-dish__img fk-dish__img--empty">
                            <UtensilsCrossed size={14} />
                          </div>
                        )}
                        <div className="flex-1 min-w-0">
                          <p className="fk-dish__name">{d.dish_name}</p>
                          {d.category_name && <p className="fk-dish__cat">{translateLabel(d.category_name)}</p>}
                        </div>
                        <div className="text-right flex-none">
                          <p className="fk-dish__price">{fmtVND(d.subtotal)}</p>
                          <p className="fk-dish__qty">{d.quantity} × {fmtVND(d.unit_price)}</p>
                        </div>
                      </motion.div>
                    );
                  })}
                </div>
              )}
              {!loading && dishes && dishes.length === 0 && (
                <div className="fk-activity__empty">{translateLabel("No items recorded")}</div>
              )}
              {!loading && meta && (
                <div className="fk-activity__total">
                  <span>
                    {translateLabel(isReservation ? 'Total Paid (Deposit)' : 'Total Paid')}
                  </span>
                  <strong>
                    {fmtVND(isReservation ? meta.total_paid : meta.total_amount)}
                  </strong>
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// ── Activity History Modal ────────────────────────────────────────────────────
function ActivityHistoryModal({ userId, onClose }) {
  const { translateLabel, language } = useLanguage();
  const [allActivity, setAllActivity] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = ''; };
  }, []);

  useEffect(() => {
    const loadHistory = async () => {
      try {
        setLoading(true); setError(null);
        const res = await getCustomerRecentActivityAll(userId);
        setAllActivity(res?.activity || []);
      } catch { setError('Could not load activity history.'); }
      finally { setLoading(false); }
    };
    loadHistory();
  }, [userId]);

  const grouped = useMemo(() => {
    if (!allActivity) return [];
    const groups = {};
    allActivity.forEach(item => {
      const d = new Date(item.created_at);
      const key = isValid(d) ? fmtMonth(d, language) : translateLabel('Unknown');
      if (!groups[key]) groups[key] = [];
      groups[key].push(item);
    });
    return Object.entries(groups);
  }, [allActivity, language, translateLabel]);

  return (
    <motion.div
      className="fixed inset-0 z-[200] flex items-stretch justify-end"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
    >
      <motion.div
        className="absolute inset-0 bg-[#1c1810]/45 backdrop-blur-[2px]"
        onClick={onClose}
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
      />
      <motion.div
        className="relative z-10 w-full max-w-lg shadow-2xl flex flex-col fk-history"
        initial={{ x: '100%' }}
        animate={{ x: 0 }}
        exit={{ x: '100%' }}
        transition={{ type: 'spring', stiffness: 320, damping: 35 }}
      >
        <div className="fk-history__head">
          <span className="fk-history__badge"><History size={18} /></span>
          <div className="fk-history__titles">
            <h2>{translateLabel("Activity History")}</h2>
            <p>{translateLabel("All your transactions & reservations")}</p>
          </div>
          <button type="button" onClick={onClose} className="fk-history__close" aria-label={translateLabel("Close")}>
            <X size={18} />
          </button>
        </div>

        <div className="fk-history__body">
          {loading && <div className="flex flex-col gap-1">{[1,2,3,4,5].map(k => <ItemSkeleton key={k}/>)}</div>}
          {error && <div className="py-12 text-center text-sm text-gray-400">{error}</div>}
          {!loading && !error && grouped.length === 0 && (
            <div className="flex flex-col items-center justify-center py-12 text-gray-400 gap-2">
              <History size={32} className="opacity-30" />
              <p className="text-sm">{translateLabel("No activity found")}</p>
            </div>
          )}
          {!loading && !error && grouped.map(([month, items]) => (
            <div key={month} className="mb-5">
              <p className="fk-history__month"><span>{month}</span></p>
              <div className="fk-activity-list">
                {items.map((item, idx) => (
                  <motion.div
                    key={`${item.type}-${item.id}-${idx}`}
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ delay: idx * 0.03 }}
                  >
                    <ActivityItemRow item={item} userId={userId} />
                  </motion.div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </motion.div>
    </motion.div>
  );
}


function useDashboardQuery(userId, dateFilter) {
  const [data, setData] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefetching, setIsRefetching] = useState(false);
  const [isError, setIsError] = useState(false);
  const [error, setError] = useState(null);
  const hasDataRef = React.useRef(false);

  const fetchAll = useCallback(async () => {
    if (!userId) return;
    if (!hasDataRef.current) {
      setIsLoading(true);
    } else {
      setIsRefetching(true);
    }
    setIsError(false);
    setError(null);
    try {
      const { startDate, endDate, range } = dateFilter;
      const [summaryRes, trendRes, catRes, actRes] = await Promise.all([
        getCustomerDashboardSummary(userId, startDate, endDate),
        getCustomerExpenditureTrend(userId, range, startDate, endDate),
        getCustomerOrdersByCategory(userId, startDate, endDate),
        getCustomerRecentActivity(userId, startDate, endDate)
      ]);

      setData({
        summary: summaryRes,
        trend: trendRes?.trend || [],
        categories: catRes?.categories || [],
        activity: actRes?.activity || []
      });
      hasDataRef.current = true;
    } catch (err) {
      console.error("Dashboard fetch error:", err);
      setIsError(true);
      setError(err);
    } finally {
      setIsLoading(false);
      setIsRefetching(false);
    }
  }, [userId, dateFilter]);

  useEffect(() => {
    fetchAll();
  }, [fetchAll]);

  return { data, isLoading, isRefetching, isError, error, refetch: fetchAll };
}

const CustomerDashboard = () => {
  const { translateLabel } = useLanguage();
  const { currentUser, setCurrentUser } = useAuth();
  const { profile } = useUserProfile(currentUser, setCurrentUser);
  const userId = currentUser?.user_id || currentUser?.userId || currentUser?.id;

  const accountOpenedDate = useMemo(() => {
    return profile?.created_at ? new Date(profile.created_at) : null;
  }, [profile]);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [draftRange, setDraftRange] = useState(() => {
    const end = new Date();
    const start = new Date();
    start.setMonth(end.getMonth() - 6);
    return { startDate: start, endDate: end, key: "selection" };
  });
  const [appliedRange, setAppliedRange] = useState(() => {
    const end = new Date();
    const start = new Date();
    start.setMonth(end.getMonth() - 6);
    return { startDate: start, endDate: end };
  });
  const [activePresetId, setActivePresetId] = useState("6m");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [selectedCategory, setSelectedCategory] = useState(null);

  // Clamp ranges when profile.created_at loads
  useEffect(() => {
    if (accountOpenedDate) {
      const minD = new Date(accountOpenedDate);
      minD.setHours(0, 0, 0, 0);

      setAppliedRange(prev => {
        if (prev.startDate && prev.startDate < minD) {
          return { ...prev, startDate: minD };
        }
        return prev;
      });

      setDraftRange(prev => {
        if (prev.startDate && prev.startDate < minD) {
          return { ...prev, startDate: minD };
        }
        return prev;
      });
    }
  }, [accountOpenedDate]);

  const closePicker = useCallback(() => setPickerOpen(false), []);
  const openPicker = useCallback(() => {
    let start = appliedRange.startDate;
    if (accountOpenedDate) {
      const minD = new Date(accountOpenedDate);
      minD.setHours(0, 0, 0, 0);
      if (!start || start < minD) {
        start = minD;
      }
    }
    setDraftRange({ startDate: start, endDate: appliedRange.endDate, key: "selection" });
    setPickerOpen(true);
  }, [appliedRange, accountOpenedDate]);

  const handleApplyDate = useCallback((sel) => {
    let start = sel.startDate;
    if (accountOpenedDate) {
      const minD = new Date(accountOpenedDate);
      minD.setHours(0, 0, 0, 0);
      if (!start || start < minD) {
        start = minD;
      }
    }
    setAppliedRange({ startDate: start, endDate: sel.endDate });
    closePicker();
  }, [closePicker, accountOpenedDate]);

  const handlePresetSelect = useCallback((preset) => {
    const range = preset.range || { startDate: preset.startDate, endDate: preset.endDate, key: "selection" };
    
    let start = range.startDate;
    if (accountOpenedDate) {
      const minD = new Date(accountOpenedDate);
      minD.setHours(0, 0, 0, 0);
      if (!start || start < minD) {
        start = minD;
      }
    }

    setActivePresetId(preset.id);
    setDraftRange({ ...range, startDate: start });
    setAppliedRange({ startDate: start, endDate: range.endDate });
    closePicker();
  }, [closePicker, accountOpenedDate]);

  const dateFilter = useMemo(() => {
    let sd = appliedRange.startDate;
    const ed = appliedRange.endDate;
    
    if (accountOpenedDate) {
      const minD = new Date(accountOpenedDate);
      minD.setHours(0, 0, 0, 0);
      if (!sd || sd < minD) {
        sd = minD;
      }
    }

    let label = "All Time";
    if (sd && ed) {
      if (isSameDay(sd, ed)) {
        label = format(sd, "dd/MM/yyyy");
      } else {
        label = `${format(sd, "dd/MM")} – ${format(ed, "dd/MM/yyyy")}`;
      }
    } else if (activePresetId === "all_time") {
      label = "All Time";
    }

    const startIso = sd ? new Date(sd).toISOString() : null;
    const endIso = ed ? new Date(ed).toISOString() : null;

    let rangeVal = "all";
    if (activePresetId === "today") rangeVal = "today";
    else if (activePresetId === "7d") rangeVal = "7d";
    else if (activePresetId === "30d") rangeVal = "30d";
    else if (activePresetId === "6m") rangeVal = "6m";
    else if (activePresetId === "1y") rangeVal = "1y";
    else if (sd && ed) rangeVal = "custom";

    return {
      range: rangeVal,
      startDate: startIso,
      endDate: endIso,
      label
    };
  }, [appliedRange, activePresetId, accountOpenedDate]);

  const { data, isLoading, isRefetching, isError, error, refetch } = useDashboardQuery(userId, dateFilter);

  const { socket } = useSocket();

  useEffect(() => {
    if (!socket || !userId) return;

    const handleRealtimeUpdate = (payload) => {
      console.log("[Dashboard] Real-time action received, reloading page...", payload);
      window.location.reload();
    };

    socket.on("STAFF_ACTION_UPDATE", handleRealtimeUpdate);
    socket.on("reservation:processed", handleRealtimeUpdate);
    socket.on("reservation:status_changed", handleRealtimeUpdate);
    socket.on("reservation:request_resolved", handleRealtimeUpdate);

    return () => {
      socket.off("STAFF_ACTION_UPDATE", handleRealtimeUpdate);
      socket.off("reservation:processed", handleRealtimeUpdate);
      socket.off("reservation:status_changed", handleRealtimeUpdate);
      socket.off("reservation:request_resolved", handleRealtimeUpdate);
    };
  }, [socket, userId, refetch]);

  if (isLoading) return <DashboardSkeleton />;

  if (isError) {
    return (
      <div className="p-6 text-center w-full h-full flex flex-col items-center justify-center">
        <p className="text-[var(--color-danger)] mb-3">{translateLabel("Failed to load data:")} {error?.message || "Server error"}</p>
        <button onClick={() => refetch()} className="px-4 py-2 rounded-lg bg-[var(--color-primary)] text-white">
          {translateLabel("Try Again")}
        </button>
      </div>
    );
  }

  const { summary, trend, categories, activity } = data || {};

  return (
    <div className={`flex-1 min-h-0 w-full flex flex-col overflow-y-auto p-4 gap-4 bg-[#f3f4f6] customer-dashboard ${isRefetching ? 'opacity-85 pointer-events-none' : ''}`}>

      {/* History Overlay */}
      <AnimatePresence>
        {historyOpen && <ActivityHistoryModal userId={userId} onClose={() => setHistoryOpen(false)} />}
      </AnimatePresence>

      {/* Orders Summary Category Details Sidebar */}
      <OrdersSummaryCategoryDetailsModal
        userId={userId}
        dateFilter={dateFilter}
        category={selectedCategory}
        onClose={() => setSelectedCategory(null)}
      />

      {/* Top Row: Header & KPIs */}
      <div className="flex-none flex flex-col gap-4">
        <div className="flex flex-col md:flex-row md:items-center justify-end gap-4">
          <div className="flex items-center gap-3">
            {isRefetching && (
              <span className="flex h-3 w-3 relative">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[#8c764b] opacity-75"></span>
                <span className="relative inline-flex rounded-full h-3 w-3 bg-[#8c764b]"></span>
              </span>
            )}
            <div className="relative z-20">
              <button
                type="button"
                onClick={() => (pickerOpen ? closePicker() : openPicker())}
                aria-expanded={pickerOpen}
                className="flex items-center justify-center bg-white border border-gray-200 w-10 h-10 rounded-xl shadow-sm hover:bg-gray-50 transition-colors text-[#8c764b]"
                title={`Filter Period: ${dateFilter.label}`}
              >
                <Calendar size={18} strokeWidth={2.2} />
              </button>
              {pickerOpen && (
                <div className="customer-dashboard__picker-wrapper">
                  <DashboardDateRangePicker
                    inline={true}
                    allowFuture={false}
                    draftRange={draftRange}
                    activePresetId={activePresetId}
                    minDate={accountOpenedDate}
                    onDraftChange={(selection) => { setDraftRange(selection); setActivePresetId("custom"); }}
                    onPresetSelect={handlePresetSelect}
                    onApply={handleApplyDate}
                    onCancel={closePicker}
                  />
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Stat Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCard label={translateLabel("Total Reservations")} value={summary?.totalReservations?.value || 0} icon={CalendarCheck} deltaPercent={summary?.totalReservations?.deltaPercent ?? null} formatValue={(v) => Math.round(v)} theme="blue" />
          <StatCard label={translateLabel("Total Expenditure")} value={summary?.totalExpenditure?.value || 0} icon={Wallet} deltaPercent={summary?.totalExpenditure?.deltaPercent ?? null} formatValue={(v) => `${Math.round(v).toLocaleString('vi-VN')} VND`} theme="red" />
          <StatCard label={translateLabel("Total Orders")} value={summary?.totalOrders?.value || 0} icon={ShoppingBag} deltaPercent={summary?.totalOrders?.deltaPercent ?? null} formatValue={(v) => Math.round(v)} theme="green" />
          <StatCard label={translateLabel("Loyalty Points")} value={summary?.totalLoyaltyPoints?.value || 0} icon={Gem} deltaPercent={summary?.totalLoyaltyPoints?.deltaPercent ?? null} formatValue={(v) => Math.round(v)} theme="gold" />
        </div>
      </div>

      {/* Middle Row: Charts */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-4 flex-none min-h-[320px]">

        {/* Orders Summary */}
        <div className="col-span-1 lg:col-span-2 bg-white rounded-2xl shadow-sm border border-gray-100 p-4 flex flex-col min-h-0 overflow-hidden orders-summary-container">
          <div className="flex justify-between items-center mb-4 flex-none">
            <div>
              <h2 className="font-bold text-gray-900 text-base">{translateLabel("Orders Summary")}</h2>
              <p className="text-xs text-gray-400 mt-1">{translateLabel("Breakdown of your recent orders")}</p>
            </div>
          </div>
          <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
            {categories && categories.length > 0 ? (
              <OrderCategoryChart data={categories} onCategoryClick={setSelectedCategory} />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center text-gray-400">
                <ShoppingBag size={32} opacity={0.3} className="mb-2" />
                <p className="text-sm">{translateLabel("No orders found.")}</p>
              </div>
            )}
          </div>
        </div>

        {/* Expenditure Chart */}
        <div className="col-span-1 lg:col-span-3 bg-white rounded-2xl shadow-sm border border-gray-100 p-4 flex flex-col min-h-0">
          <div className="flex justify-between items-center mb-4 flex-none">
            <div>
              <h2 className="font-bold text-gray-900 text-base">{translateLabel("Expenditure")}</h2>
              <p className="text-xs text-gray-400 mt-1">{translateLabel("Your spending over time")}</p>
            </div>
          </div>
          <div className="flex-1 min-h-0">
            {trend && trend.length > 0 ? (
              <ExpenditureTrendChart data={trend} />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center text-gray-400">
                <Wallet size={32} opacity={0.3} className="mb-2" />
                <p className="text-sm">{translateLabel("No transactions found.")}</p>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Bottom Row: Recent Activity */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 flex-none min-h-[300px]">
        <div className="col-span-1 lg:col-span-2 bg-white rounded-2xl shadow-sm border border-gray-100 p-4 flex flex-col min-h-0">
          <div className="flex justify-between items-center mb-3 flex-none">
            <div>
              <h2 className="font-bold text-gray-900 text-base">{translateLabel("Recent Activity")}</h2>
              <p className="text-xs text-gray-400 mt-0.5">{translateLabel("Your latest transactions and reservations")}</p>
            </div>
            {/* History button */}
            <button
              onClick={() => setHistoryOpen(true)}
              className="fk-history-btn"
            >
              <History size={13} /> {translateLabel("History")}
            </button>
          </div>
          <div className="fk-activity-list overflow-y-auto flex-1 pr-1 max-h-[260px]">
            {!activity || activity.length === 0 ? (
              <div className="flex flex-col items-center justify-center h-full text-gray-400 gap-2">
                <History size={28} className="opacity-30" />
                <p className="text-sm">{translateLabel("No activities found in this period.")}</p>
                <button onClick={() => setHistoryOpen(true)} className="text-xs text-[#8c764b] underline">{translateLabel("View all history")}</button>
              </div>
            ) : (
              activity.map((item, idx) => (
                <ActivityItemRow key={`${item.type}-${item.id}-${idx}`} item={item} userId={userId} />
              ))
            )}
          </div>
        </div>

        <div className="col-span-1 customer-dashboard__manage rounded-2xl shadow-lg p-5 flex flex-col justify-between text-white relative overflow-hidden flex-none lg:flex-auto">
          <div className="absolute top-4 right-4 w-20 h-20 bg-white/5 rounded-3xl border border-white/10 rotate-12"></div>
          <div className="absolute bottom-4 right-12 w-28 h-28 bg-white/5 rounded-3xl border border-white/10 -rotate-12"></div>
          <div className="z-10 relative">
            <h2 className="text-xl font-bold mb-1 leading-tight">{translateLabel("Manage")}<br />{translateLabel("profile settings")}</h2>
            <p className="text-gray-400 text-xs w-5/6">{translateLabel("Update your personal information, address, and preferences.")}</p>
          </div>
          <Link to="/profile/details" className="z-10 mt-4 inline-flex items-center gap-2 text-xs font-semibold hover:text-[#8c764b] transition-colors self-start bg-white/10 px-4 py-2 rounded-xl backdrop-blur-sm border border-white/10 hover:bg-white hover:text-gray-900 text-white">
            {translateLabel("Go to Profile")} <ArrowRight size={14} />
          </Link>
        </div>
      </div>

      <style dangerouslySetInnerHTML={{ __html: `
        /* Date Picker Popover Overrides */
        .sfx-dp-popover {
          background: #ffffff !important;
          border: 1px solid #e5e7eb !important;
          border-radius: 16px !important;
          box-shadow: 0 10px 40px rgba(0,0,0,0.12) !important;
          color: #374151 !important;
          overflow: hidden !important;
          display: inline-flex !important;
          flex-direction: column !important;
        }

        .sfx-dp-body {
          display: grid !important;
          grid-template-columns: 180px max-content !important;
          background: #ffffff !important;
        }

        .sfx-dp-presets {
          display: flex !important;
          flex-direction: column !important;
          gap: 6px !important;
          padding: 16px 12px !important;
          border-right: 1px solid #f3f4f6 !important;
          background: #f9fafb !important;
        }

        .sfx-dp-preset {
          border: none !important;
          background: transparent !important;
          text-align: left !important;
          padding: 8px 12px !important;
          border-radius: 8px !important;
          font-size: 13px !important;
          font-weight: 500 !important;
          color: #4b5563 !important;
          cursor: pointer !important;
          transition: all 0.15s ease !important;
        }

        .sfx-dp-preset:hover {
          background: rgba(140, 118, 75, 0.08) !important;
          color: #8c764b !important;
        }

        .sfx-dp-preset.is-active {
          background: rgba(140, 118, 75, 0.12) !important;
          color: #8c764b !important;
          font-weight: 600 !important;
        }

        .sfx-dp-foot {
          display: flex !important;
          align-items: center !important;
          justify-content: space-between !important;
          padding: 12px 16px !important;
          border-top: 1px solid #f3f4f6 !important;
          background: #ffffff !important;
        }

        .sfx-dp-range-label {
          font-size: 13px !important;
          font-weight: 500 !important;
          color: #4b5563 !important;
          margin-right: auto !important;
        }

        .sfx-dp-foot-actions {
          display: flex !important;
          gap: 8px !important;
        }

        .sfx-btn {
          display: inline-flex !important;
          align-items: center !important;
          justify-content: center !important;
          font-size: 13px !important;
          font-weight: 600 !important;
          border-radius: 8px !important;
          cursor: pointer !important;
          transition: all 0.15s ease !important;
          border: 1px solid transparent !important;
          padding: 8px 16px !important;
        }

        .sfx-btn--ghost {
          background: #ffffff !important;
          border-color: #d1d5db !important;
          color: #374151 !important;
        }

        .sfx-btn--ghost:hover {
          background: #f9fafb !important;
          border-color: #9ca3af !important;
        }

        .sfx-btn--gold {
          background: #8c764b !important;
          color: #ffffff !important;
        }

        .sfx-btn--gold:hover {
          background: #735f3a !important;
        }

        .rdrDateRangePickerWrapper {
          background: #ffffff !important;
        }
      `}} />
    </div>
  );
};

export default CustomerDashboard;
