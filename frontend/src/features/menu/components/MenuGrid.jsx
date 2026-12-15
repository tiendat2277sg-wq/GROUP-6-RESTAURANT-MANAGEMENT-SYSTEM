import SetMenuArtwork from './SetMenuArtwork.jsx';
import { useLanguage } from '@/core/i18n/LanguageProvider.jsx';
import { useRef, useState } from 'react';
import { menuImages, resolveDishImage } from '../data/menuAssets.js';
import { formatVND } from '@/core/utils/formatCurrency';
import { flyToCart } from '../utils/flyToCart.js';
import { setMenus } from '../data/omakaseMenus.js';
import { BookmarkButton } from './BookmarkButton.jsx';

const FALLBACK_IMAGE = menuImages.hero;


// Omakase sets can only be ordered from a live Omakase counter session, or picked in the
// reservation flow after choosing an Omakase seat; never from the public menu browser.
function isOmakaseSetDish(dish) {
  const cat = `${dish?.categoryId || ''} ${dish?.categoryName || ''} ${dish?.category_name || ''}`;
  return dish?.type === 'omakase' || /omakase/i.test(cat);
}

function MenuGrid({
  dishes,
  onPreviewImage,
  layoutVariant = 'grid',
  canAddToCart = false,
  allowOmakaseSet = false,
  omakaseView = false,
  onAddToCart,
  cartFabRef,
  isCustomer = false,
  onBookmark,
  isFavorite,
}) {
  if (layoutVariant === 'set-cards') {
    return (
      <div className="menu-set-cards">
        {dishes.map((dish, index) => (
          <SetMenuCard
            key={dish.id}
            dish={dish}
            index={index}
            onPreviewImage={onPreviewImage}
            canAddToCart={canAddToCart && (allowOmakaseSet || !(omakaseView || isOmakaseSetDish(dish)))}
            onAddToCart={onAddToCart}
            cartFabRef={cartFabRef}
            isCustomer={isCustomer}
            onBookmark={onBookmark}
            isFavorite={isFavorite}
          />
        ))}
      </div>
    );
  }

  return (
    <div className="menu-grid grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
      {dishes.map((dish, index) => (
        <MenuCard
          key={dish.id}
          dish={dish}
          index={index}
          onPreviewImage={onPreviewImage}
          canAddToCart={canAddToCart && (allowOmakaseSet || !(omakaseView || isOmakaseSetDish(dish)))}
          onAddToCart={onAddToCart}
          cartFabRef={cartFabRef}
          isCustomer={isCustomer}
          onBookmark={onBookmark}
          isFavorite={isFavorite}
        />
      ))}
    </div>
  );
}

function useAddToCartHandler({ dish, imageSrc, canAddToCart, onAddToCart, cartFabRef }) {
  const imageWrapRef = useRef(null);

  const handleAdd = (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!canAddToCart || !onAddToCart) return;

    const source = imageWrapRef.current;
    const target = cartFabRef?.current;

    flyToCart({
      sourceElement: source,
      targetElement: target,
      imageSrc,
      onComplete: () => onAddToCart(dish),
    });
  };

  return { imageWrapRef, handleAdd };
}

function MenuAddButton({ onClick, label, text }) {
  return (
    <button
      type="button"
      className="menu-recommendation-add menu-card__add-pill"
      onClick={onClick}
      aria-label={label}
    >
      <span aria-hidden="true">+</span> {text}
    </button>
  );
}

function MenuCard({
  dish,
  index,
  onPreviewImage,
  canAddToCart,
  onAddToCart,
  cartFabRef,
  isCustomer,
  onBookmark,
  isFavorite,
}) {
  const { translateLabel, language } = useLanguage();
  const resolved = resolveDishImage(dish.image) || FALLBACK_IMAGE;
  const [imageSrc, setImageSrc] = useState(resolved);
  const { imageWrapRef, handleAdd } = useAddToCartHandler({
    dish,
    imageSrc,
    canAddToCart,
    onAddToCart,
    cartFabRef,
  });
  const saved = isFavorite ? isFavorite(dish.id ?? dish.dish_id) : false;

  const openPreview = () => {
    onPreviewImage?.({ ...dish, image: imageSrc });
  };


  return (
    <article
      className={`menu-card menu-grid__card menu-reveal menu-reveal-item flex flex-row md:flex-col gap-4 p-3 md:p-0 bg-white md:bg-transparent rounded-xl md:rounded-none shadow-sm md:shadow-none relative ${(dish.is_available === false || dish.is_available === 0) ? 'menu-card--unavailable' : ''}`}
      style={{
        animationDelay: `${index * 45}ms`,
        '--reveal-index': index,
        ...((dish.is_available === false || dish.is_available === 0) ? { opacity: 0.85 } : {})
      }}
    >
      <div className="menu-card__imageArea relative w-24 h-24 md:w-full md:h-auto shrink-0 rounded-lg md:rounded-none overflow-hidden">
        <button
          type="button"
          className="menu-card__imageBtn"
          onClick={openPreview}
          aria-label={language === 'en' ? `View larger image of ${translateLabel(dish.name)}` : `Xem ảnh lớn của ${translateLabel(dish.name)}`}
        >
          <div
            ref={imageWrapRef}
            className="menu-card__imageWrap menu-grid__media"
            style={(dish.is_available === false || dish.is_available === 0) ? { filter: 'grayscale(100%) opacity(75%)' } : {}}
          >
            <img
              src={imageSrc}
              alt={dish.name}
              className="menu-card__image menu-grid__media-img"
              loading="lazy"
              onError={() => {
                if (imageSrc !== FALLBACK_IMAGE) setImageSrc(FALLBACK_IMAGE);
              }}
            />
          </div>
        </button>
        {isCustomer ? (
          <BookmarkButton
            isSaved={saved}
            onToggle={() => onBookmark?.(dish)}
          />
        ) : null}
      </div>
      <div className="menu-card__body menu-grid__body flex-1 flex flex-col justify-center">
        <div className="menu-card__titleRow">
          <h3 className="menu-card__title menu-card__name menu-grid__name">{translateLabel(dish.name)}</h3>
          {dish.badge ? (
            <span className="menu-item__badge">{dish.badge}</span>
          ) : null}
        </div>
        {dish.description ? (
          <p className="menu-card__description menu-card__desc menu-grid__desc">
            {translateLabel(dish.description)}
          </p>
        ) : (
          <p className="menu-card__description menu-card__desc menu-grid__desc" aria-hidden="true">
            &nbsp;
          </p>
        )}
        <div className="menu-card__priceRow">
          <p className="menu-card__price menu-grid__price">
            {formatVND(dish.price)}
            {(dish.is_available === false || dish.is_available === 0) && (
              <span style={{
                display: 'inline-block',
                marginLeft: '12px',
                backgroundColor: '#fee2e2',
                color: '#dc2626',
                padding: '4px 12px',
                borderRadius: '9999px',
                fontFamily: "'Hanken Grotesk', system-ui, sans-serif",
                fontSize: '12px',
                fontWeight: '700',
                verticalAlign: 'middle'
              }}>
                {translateLabel("Out of Dish")}
              </span>
            )}
          </p>
          {canAddToCart && dish.is_available !== false && dish.is_available !== 0 ? (
            <MenuAddButton
              onClick={handleAdd}
              text={translateLabel("Add Item")}
              label={language === 'en' ? `Add ${translateLabel(dish.name)} to cart` : `Thêm ${translateLabel(dish.name)} vào giỏ`}
            />
          ) : null}
        </div>
      </div>
    </article>
  );
}

function SetMenuCard({
  dish,
  index,
  onPreviewImage,
  canAddToCart,
  onAddToCart,
  cartFabRef,
  isCustomer,
  onBookmark,
  isFavorite,
}) {
  const { translateLabel, language } = useLanguage();
  const resolved = resolveDishImage(dish.image) || FALLBACK_IMAGE;
  const [imageSrc, setImageSrc] = useState(resolved);
  const { imageWrapRef, handleAdd } = useAddToCartHandler({
    dish,
    imageSrc,
    canAddToCart,
    onAddToCart,
    cartFabRef,
  });

  const saved = isFavorite ? isFavorite(dish.id ?? dish.dish_id) : false;

  const setCard = dish.setCard ?? {};
  const courses = setMenus[dish.id];
  const titleLines = setCard.titleLines ?? [dish.name];

  const openPreview = () => {
    onPreviewImage?.({ ...dish, image: imageSrc });
  };

  return (
    <article
      className={`menu-set-card menu-reveal menu-reveal-item flex flex-row md:flex-col gap-4 p-3 md:p-0 bg-white md:bg-transparent rounded-xl md:rounded-none shadow-sm md:shadow-none relative ${setCard.alt ? ' menu-set-card--alt' : ''} ${(dish.is_available === false || dish.is_available === 0) ? 'menu-card--unavailable' : ''}`}
      style={{
        animationDelay: `${index * 60}ms`,
        '--reveal-index': index,
        ...((dish.is_available === false || dish.is_available === 0) ? { opacity: 0.85 } : {})
      }}
    >
      <div className={courses ? 'omakase-menu-sheet' : 'menu-set-card__imageArea relative w-24 h-24 md:w-full md:h-auto shrink-0 rounded-lg md:rounded-none overflow-hidden'}>
        {courses ? (
          <button type="button" ref={imageWrapRef} className="menu-set-card__imageBtn"
            onClick={openPreview} aria-label={`${translateLabel("Xem hình từng món của")} ${dish.name}`}>
            <SetMenuArtwork dish={dish} src={dish.image}
              alt={`Thực đơn ${dish.name}: ${courses.join(', ')}`} />
          </button>
        ) : (
        <button
          type="button"
          className="menu-set-card__imageBtn"
          onClick={openPreview}
          aria-label={language === 'en' ? `View larger image of ${translateLabel(dish.name)}` : `Xem ảnh lớn của ${translateLabel(dish.name)}`}
        >
          <div
            ref={imageWrapRef}
            className="menu-set-card__imageWrap"
            style={(dish.is_available === false || dish.is_available === 0) ? { filter: 'grayscale(100%) opacity(70%)' } : {}}
          >
            <img
              src={imageSrc}
              alt={dish.name}
              className="menu-set-card__image"
              loading="lazy"
              onError={() => {
                if (imageSrc !== FALLBACK_IMAGE) setImageSrc(FALLBACK_IMAGE);
              }}
            />
          </div>
        </button>
        )}
        {isCustomer ? (
          <BookmarkButton
            isSaved={saved}
            onToggle={() => onBookmark?.(dish)}
          />
        ) : null}
      </div>

      {setCard.label ? (
        <p
          className={`menu-set-card__label${setCard.labelMuted ? ' menu-set-card__label--muted' : ''
            }`}
        >
          {translateLabel(setCard.label)}
        </p>
      ) : null}

      <h3 className="menu-set-card__title">
        {titleLines.map((line) => (
          <span key={line} className="menu-set-card__title-line">
            {line}
            <br />
          </span>
        ))}
      </h3>

      {!courses && dish.description ? (
        <p className="menu-set-card__desc">{translateLabel(dish.description)}</p>
      ) : null}

      <div className="menu-card__priceRow">
        <p className="menu-card__price menu-grid__price">
          {formatVND(dish.price)}
          {(dish.is_available === false || dish.is_available === 0) && (
            <span style={{
              display: 'inline-block',
              marginLeft: '12px',
              backgroundColor: '#fee2e2',
              color: '#dc2626',
              padding: '4px 12px',
              borderRadius: '9999px',
              fontFamily: "'Hanken Grotesk', system-ui, sans-serif",
              fontSize: '12px',
              fontWeight: '700',
              verticalAlign: 'middle'
            }}>
              {translateLabel("Out of Dish")}
            </span>
          )}
        </p>
        {canAddToCart && dish.is_available !== false && dish.is_available !== 0 ? (
          <MenuAddButton
            onClick={handleAdd}
            text={translateLabel("Add Item")}
            label={language === 'en' ? `Add ${translateLabel(dish.name)} to cart` : `Thêm ${translateLabel(dish.name)} vào giỏ`}
          />
        ) : null}
      </div>
    </article>
  );
}

export default MenuGrid;
