import CustomerReviewList from './CustomerReviewList';
import './CustomerReviewList.css';
import CustomerReviewDrawer from './CustomerReviewDrawer';
import { PageSeo } from './PageSeo';
import { addDoc, updateDoc, serverTimestamp } from 'firebase/firestore';
import './CustomerReviewDrawer.css';
// Vite: import all images in assets at build time
// Updated to new Vite API
const images = import.meta.glob('../assets/*', { eager: true, query: '?url', import: 'default' });

function ProductImage({ src, alt, ...props }) {
  // If src is an HTTP/HTTPS URL, use it directly. Otherwise treat as asset
  if (!src) return <img src="" alt={alt} {...props} />;
  if (src.startsWith('http://') || src.startsWith('https://')) {
    return <img src={src} alt={alt} {...props} />;
  }
  // Legacy asset handling
  if (src && !src.startsWith('http')) {
    const match = Object.entries(images).find(([key]) => key.endsWith('/' + src));
    if (match) {
      return <img src={match[1]} alt={alt} {...props} />;
    }
  }
  return <img src={src} alt={alt} {...props} />;
}

import { useParams, useLocation } from 'react-router-dom';
import { useState, useRef, useEffect } from 'react';
import { FaPlus, FaMinus } from 'react-icons/fa';
import './ProductLanding.css';
import ProductReviews from './ProductReviews';
import ProductRating from './ProductRating';
import CustomerReviewSummary from './CustomerReviewSummary';
import { collection, query, where, onSnapshot, doc } from 'firebase/firestore';
import { db } from '../firebase';
import './CustomerReviewSummary.css';

function ProductLanding({ products, onAddToCart, onAddToWishlist }) {
  // Collapsible sections state
  const [openSections, setOpenSections] = useState({
    how: true,
    inside: false,
    faqs: false,
    reviews: true,
  });
  const toggleSection = (key) => setOpenSections(s => ({ ...s, [key]: !s[key] }));

  const { id } = useParams();
  const location = useLocation();
  let product = null;
  const EXCLUDE_NAMES = ['PURE INSTANT COFFEE', 'HAZELNUT', 'VANILLA COFFEE'];
  // Try to find by id in products array (Firestore live data)
  if (id) {
    product = products.find(p => String(p.id) === String(id));
  }
  // If not found, fallback to location.state (e.g. from BestSellerSection, Wishlist, Cart)
  if (!product && location.state?.product) {
    // Try to match by name or fallback to state product
    const stateProduct = location.state.product;
    product = products.find(p => p.id === stateProduct.id || p.name === stateProduct.name) || stateProduct;
  }
  // If product is in exclusion list, block rendering and show not found
  if (product && EXCLUDE_NAMES.includes(String(product.name || '').trim().toUpperCase())) {
    product = null;
  }
  // Patch: If product only has 'image' (from best seller), synthesize mainImage and images
  if (product && !product.mainImage && product.image) {
    product = {
      ...product,
      mainImage: product.image,
      images: [product.image],
      description: product.desc || product.description || '',
      brand: product.brand || 'Bold & Brew',
    };
  }

  // Customer reviews state for summary (must be after product is determined)
  const [allReviews, setAllReviews] = useState([]);
  const [showReviewDrawer, setShowReviewDrawer] = useState(false);
  const [editingReview, setEditingReview] = useState(null);
  const [myReviewIds, setMyReviewIds] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('myReviewIds')) || [];
    } catch (e) {
      return [];
    }
  });
  useEffect(() => {
    if (!product?.id) return;
    const q = query(collection(db, 'reviews'), where('productId', '==', product.id));
    const unsub = onSnapshot(q, (snap) => {
      setAllReviews(snap.docs.map(doc => ({ id: doc.id, ...doc.data() })));
    });
    return () => unsub();
  }, [product?.id]);

  // For espresso, show a fixed set of images as gallery
  // Live subscription to this product doc to get updated images
  const [productSnapshot, setProductSnapshot] = useState(null);
  useEffect(() => {
    if (!id) return;
    const ref = doc(db, 'products', id);
    const unsub = onSnapshot(ref, { includeMetadataChanges: true }, snap => {
      if (snap.exists() || !snap.metadata.fromCache) {
        setProductSnapshot({ id, product: snap.exists() ? { ...snap.data(), id: snap.id } : null });
      }
    });
    return () => unsub();
  }, [id]);

  const currentSnapshot = productSnapshot?.id === id ? productSnapshot : null;
  const liveProduct = currentSnapshot?.product;
  const effectiveProduct = liveProduct || product;
  // Build gallery strictly from Firestore product fields
  const dynamicImages = (effectiveProduct?.images && Array.isArray(effectiveProduct.images))
    ? effectiveProduct.images.filter(img => typeof img === 'string' && img.trim() !== '')
    : [];
  const mainImg = effectiveProduct?.mainImage && typeof effectiveProduct.mainImage === 'string' && effectiveProduct.mainImage.trim() !== '' ? effectiveProduct.mainImage.trim() : null;
  // Build gallery: remove duplicates using a Set to prevent same image showing twice
  const galleryImages = Array.from(new Set([
    ...(mainImg ? [mainImg] : []),
    ...dynamicImages
  ]));
  if (process.env.NODE_ENV !== 'production') {
    console.log('ProductLanding raw images array:', effectiveProduct?.images);
    console.log('ProductLanding built galleryImages:', galleryImages);
  }
  const [selectedImage, setSelectedImage] = useState(galleryImages[0] || '');
  useEffect(() => {
    const first = galleryImages[0] || mainImg || '';
    setSelectedImage(first);
  }, [effectiveProduct?.id, galleryImages.map(i=>i).join('|')]);
  // Responsive breakpoint for gallery orientation
  const [isMobile, setIsMobile] = useState(typeof window !== 'undefined' ? window.innerWidth <= 900 : false);
  useEffect(() => {
    const onResize = () => setIsMobile(window.innerWidth <= 900);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const [showZoom, setShowZoom] = useState(false);
  const [zoomPos, setZoomPos] = useState({ x: 0, y: 0 });
  const imgRef = useRef(null);
  const galleryRef = useRef(null);

  // Only advertise catalog URLs that can be opened directly without router state.
  const catalogProduct = String(effectiveProduct?.id) === id &&
    (liveProduct || products.some(item => String(item.id) === id)) ? effectiveProduct : null;
  const path = catalogProduct ? `/product/${encodeURIComponent(id)}` : undefined;
  const name = catalogProduct?.name?.trim();
  const displayedName = effectiveProduct?.name || '';
  const isChicoryBlend = /\b70\s*%\s*coffee[\s,/&-]+30\s*%\s*chicory\b/i.test(displayedName);
  const isPureCoffee = /\bpure instant coffee\b/i.test(displayedName);
  const shortName = name?.split('|')[0].replace(/^Bold\s*&\s*Brew\s*/i, '').trim();
  const jarSize = name?.match(/\b\d+\s*g\b/i)?.[0];
  const productTitle = isChicoryBlend
    ? 'South Indian-Style Instant Coffee with Chicory'
    : shortName;
  const title = jarSize && productTitle && !productTitle.includes(jarSize)
    ? `${productTitle} ${jarSize}` : productTitle;
  const rawDescription = catalogProduct?.description;
  const description = (Array.isArray(rawDescription) ? rawDescription.join(' ') : String(rawDescription || ''))
    .replace(/\s+/g, ' ').trim();
  const imageSource = galleryImages[0];
  const imageAsset = imageSource && (Object.entries(images).find(([key]) => key.endsWith(`/${imageSource}`))?.[1] || imageSource);
  const image = imageAsset && /^(https?:\/\/|\/)/.test(imageAsset)
    ? new URL(imageAsset, 'https://boldandbrew.com').href : undefined;
  const price = Number(catalogProduct?.price);
  const stock = catalogProduct?.stock;
  const schema = name && image && Number.isFinite(price) && price > 0 ? {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name,
    image,
    ...(description && { description }),
    brand: { '@type': 'Brand', name: catalogProduct.brand || 'Bold & Brew' },
    offers: {
      '@type': 'Offer',
      url: `https://boldandbrew.com${path}`,
      priceCurrency: 'INR',
      price,
      ...(Number.isFinite(stock) && stock >= 0 && {
        availability: stock === 0 ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock',
      }),
    },
  } : null;
  const seo = <PageSeo
    path={path}
    title={title || 'Coffee Products'}
    description={description.length > 160 ? `${description.slice(0, 157).replace(/\s+\S*$/, '')}…` : description}
    image={image}
    type={catalogProduct ? 'product' : 'website'}
    noIndex={Boolean(currentSnapshot && !catalogProduct)}
  />;

  if (!effectiveProduct) {
    return <>{seo}<div style={{ padding: '2rem', textAlign: 'center' }}>Product not found</div></>;
  }

  return (
    <>
      {seo}
      {schema && <script type="application/ld+json">{JSON.stringify(schema).replace(/</g, '\\u003c')}</script>}

      <div className="product-landing">
        {/* Main image and thumbnails */}
        <div className="product-main-image">
          <div style={{position:'relative',display:'inline-block'}}>
            <ProductImage
              ref={imgRef}
              src={selectedImage}
              alt={effectiveProduct.name}
              style={{ cursor: isMobile ? 'default' : 'zoom-in', width: '100%', maxWidth: 400, borderRadius: 12 }}
              onMouseEnter={() => { if (!isMobile) setShowZoom(true); }}
              onMouseLeave={() => setShowZoom(false)}
              onMouseMove={e => {
                if (isMobile) return;
                const rect = imgRef.current.getBoundingClientRect();
                const x = e.clientX - rect.left;
                const y = e.clientY - rect.top;
                setZoomPos({ x, y });
              }}
              onClick={() => {
                // On mobile, if zoom gets stuck by some weird interaction, clicking it again clears it
                if (isMobile) setShowZoom(false);
              }}
            />
            {showZoom && !isMobile && (() => {
              // resolve actual image URL for local assets
              let zoomImgUrl = selectedImage;
              if (selectedImage && !selectedImage.startsWith('http')) {
                const match = Object.entries(images).find(([key]) => key.endsWith('/' + selectedImage));
                if (match) zoomImgUrl = match[1];
              }
              return (
                <div
                  style={{
                    position: 'absolute',
                    left: Math.max(0, Math.min(zoomPos.x - 60, (imgRef.current?.width || 300) - 120)),
                    top: Math.max(0, Math.min(zoomPos.y - 60, (imgRef.current?.height || 300) - 120)),
                    width: 120,
                    height: 120,
                    border: '2px solid #7c5a3a',
                    borderRadius: 8,
                    overflow: 'hidden',
                    boxShadow: '0 2px 12px #0003',
                    background: '#fff',
                    zIndex: 10,
                    pointerEvents: 'none',
                  }}
                >
                  <div
                    style={{
                      width: 240,
                      height: 240,
                      backgroundImage: `url(${zoomImgUrl})`,
                      backgroundRepeat: 'no-repeat',
                      backgroundPosition: `-${Math.max(0, Math.min(zoomPos.x - 60, (imgRef.current?.width || 300) - 120))*2}px -${Math.max(0, Math.min(zoomPos.y - 60, (imgRef.current?.height || 300) - 120))*2}px`,
                      backgroundSize: `${(imgRef.current?.width || 300)*2}px ${(imgRef.current?.height || 300)*2}px`,
                      filter: 'contrast(1.1) saturate(1.1)',
                      imageRendering: 'auto',
                    }}
                  />
                </div>
              );
            })()}
          </div>
          {/* Thumbnails gallery */}
          {isMobile ? (
            <div className={`product-images mobile-horizontal`}>
              {galleryImages.map((img, index) => (
                <ProductImage
                  key={index}
                  src={img}
                  alt={`${effectiveProduct.name} ${index}`}
                  className={`thumb-image${selectedImage === img ? ' selected' : ''}`}
                  onClick={() => setSelectedImage(img)}
                  style={{border:selectedImage===img?'3px solid #bf360c':'2px solid #d9c9bb'}}
                />
              ))}
            </div>
          ) : (
            <div className="desktop-gallery-wrapper" style={{position:'relative',height:420}}>
              <button type="button" aria-label="Scroll up" onClick={()=>galleryRef.current?.scrollBy({top:-120,behavior:'smooth'})} className="gallery-arrow gallery-arrow-top">▲</button>
              <div ref={galleryRef} className={`product-images desktop-vertical`} style={{scrollBehavior:'smooth'}}>
                {galleryImages.map((img, index) => (
                  <ProductImage
                    key={index}
                    src={img}
                    alt={`${effectiveProduct.name} ${index}`}
                    className={`thumb-image${selectedImage === img ? ' selected' : ''}`}
                    onClick={() => setSelectedImage(img)}
                    style={{border:selectedImage===img?'3px solid #bf360c':'2px solid #d9c9bb'}}
                  />
                ))}
              </div>
              <button type="button" aria-label="Scroll down" onClick={()=>galleryRef.current?.scrollBy({top:120,behavior:'smooth'})} className="gallery-arrow gallery-arrow-bottom">▼</button>
            </div>
          )}
        </div>

        {/* Right product details */}
        <div className="product-details">
          <h1>{effectiveProduct.name}</h1>
          <span className="brand">{effectiveProduct.brand}</span>
          <div style={{ margin: '6px 0 8px 0' }}>
            <ProductRating productId={effectiveProduct.id} />
          </div>
          <div>
            <span className="price">₹{effectiveProduct.price}</span>
            <span className="discount">₹{effectiveProduct.originalPrice}</span>
          </div>
          {effectiveProduct.stock === 0 && (
            <div className="out-of-stock-badge" style={{position:'static',margin:'10px 0 0 0',display:'inline-block',background:'#b71c1c',color:'#fff',fontWeight:700,fontSize:'1.1em',padding:'4px 14px',borderRadius:'8px',letterSpacing:'0.5px',boxShadow:'0 2px 8px #bcae9e33',zIndex:2,textAlign:'center'}}>Out of Stock</div>
          )}
          <div className="buttons" style={{display:'flex', gap:'0.6rem', marginLeft:'-10px', flexWrap:'wrap'}}>
            <button onClick={() => onAddToCart(effectiveProduct)} disabled={effectiveProduct.stock === 0} style={{padding: window.innerWidth > 900 ? '1.1rem 2.2rem' : window.innerWidth > 768 ? '0.9rem 1.8rem' : '0.8rem 1.6rem', border:'none', cursor:effectiveProduct.stock === 0 ? 'not-allowed' : 'pointer', borderRadius:'10px', fontWeight:'700', fontSize: window.innerWidth > 900 ? '0.9rem' : window.innerWidth > 768 ? '0.8rem' : '0.75rem', background:'linear-gradient(135deg, #d32f2f 0%, #bf360c 100%)', color:'white', transition:'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)', opacity: effectiveProduct.stock === 0 ? 0.5 : 1, boxShadow: effectiveProduct.stock === 0 ? 'none' : '0 4px 15px rgba(191, 54, 12, 0.4)', transform: 'translateY(0)', letterSpacing:'0.5px', textTransform:'uppercase'}} onMouseEnter={(e) => {if(effectiveProduct.stock !== 0) e.target.style.transform = 'translateY(-2px)'; if(effectiveProduct.stock !== 0) e.target.style.boxShadow = '0 8px 25px rgba(191, 54, 12, 0.6)';}} onMouseLeave={(e) => {e.target.style.transform = 'translateY(0)'; e.target.style.boxShadow = effectiveProduct.stock === 0 ? 'none' : '0 4px 15px rgba(191, 54, 12, 0.4)';}}>🛒 Add to Cart</button>
            <button onClick={() => onAddToWishlist(effectiveProduct)} disabled={effectiveProduct.stock === 0} style={{padding: window.innerWidth > 900 ? '1.1rem 2.2rem' : window.innerWidth > 768 ? '0.9rem 1.8rem' : '0.8rem 1.6rem', border:'2px solid #bf360c', cursor:effectiveProduct.stock === 0 ? 'not-allowed' : 'pointer', borderRadius:'10px', fontWeight:'700', fontSize: window.innerWidth > 900 ? '0.9rem' : window.innerWidth > 768 ? '0.8rem' : '0.75rem', background:'transparent', color:'#bf360c', transition:'all 0.3s cubic-bezier(0.4, 0, 0.2, 1)', opacity: effectiveProduct.stock === 0 ? 0.5 : 1, boxShadow: 'none', transform: 'translateY(0)', letterSpacing:'0.5px', textTransform:'uppercase'}} onMouseEnter={(e) => {if(effectiveProduct.stock !== 0) e.target.style.background = 'rgba(191, 54, 12, 0.1)'; if(effectiveProduct.stock !== 0) e.target.style.transform = 'translateY(-2px)'; if(effectiveProduct.stock !== 0) e.target.style.boxShadow = '0 8px 25px rgba(191, 54, 12, 0.3)';}} onMouseLeave={(e) => {e.target.style.background = 'transparent'; e.target.style.transform = 'translateY(0)'; e.target.style.boxShadow = 'none';}}>❤️ Wishlist</button>
          </div>
          <div className="description">
            <h4 style={{ fontWeight: 'bold', fontSize: '1.25em', marginBottom: '0.3em' }}>Description</h4>
            {Array.isArray(effectiveProduct.description) ? (
              <ul style={{ paddingLeft: '1.2rem', margin: '0 0 1rem 0' }}>
                {effectiveProduct.description.map((point, idx) => (
                  <li key={idx} style={{ marginBottom: '0.4rem', lineHeight: '1.5', color: '#555' }}>{point}</li>
                ))}
              </ul>
            ) : (
              <p>{effectiveProduct.description}</p>
            )}
          </div>
        </div>
      </div>

      {/* Collapsible Info Sections */}
      <div className="product-info-sections">
        {/* How To Use */}
        <div className="info-section">
          <div className="info-header" onClick={() => toggleSection('how')}>
            <span>How To Use?</span>
            <span className="icon">{openSections.how ? <FaMinus /> : <FaPlus />}</span>
          </div>
          {openSections.how && (
            <div className="info-content">
              <ol className="how-steps">
                <li><b>Step 1</b> - Add 2 gms of Coffee Powder to 180 ml of Hot/Cold Milk.</li>
                <li><b>Step 2</b> - Add sugar as per your taste.</li>
                <li><b>Step 3</b> - Blend for Frothy Cold Coffee/ Stir for Delicious Hot Coffee!</li>
                <li><b>Step 4</b> - Voila! Your Instant Coffee is ready.</li>
              </ol>
            </div>
          )}
        </div>
        {/* What's Inside */}
        <div className="info-section">
          <div className="info-header" onClick={() => toggleSection('inside')}>
            <span>What's Inside?</span>
            <span className="icon">{openSections.inside ? <FaMinus /> : <FaPlus />}</span>
          </div>
          {openSections.inside && (
            <div className="info-content">
              {isChicoryBlend && <p>This South Indian-style instant coffee blend contains <b>70% coffee and 30% chicory</b>.</p>}
              {!isChicoryBlend && isPureCoffee && <p>This jar contains <b>100% instant coffee</b> with no chicory.</p>}
              <p>Check the product packaging for the full ingredient list and serving instructions.</p>
            </div>
          )}
        </div>
        {/* FAQs */}
        <div className="info-section">
          <div className="info-header" onClick={() => toggleSection('faqs')}>
            <span>FAQs</span>
            <span className="icon">{openSections.faqs ? <FaMinus /> : <FaPlus />}</span>
          </div>
          {openSections.faqs && (
            <div className="info-content faqs">
              <div className="faq-item"><b>What is the shelf life of your instant coffee?</b><br/>Our instant coffee has a best-by date of 24 months from the date of manufacture. However, for the freshest and most vibrant flavor, we recommend enjoying it within 12-18 months of opening, as long as it is stored in a cool, dry place with the lid tightly sealed. Proper storage is key to preserving the rich aroma and taste of every granule.</div>
              <div className="faq-item"><b>Can I add the coffee powder to hot/cold milk or water?</b><br/>Absolutely! Our instant coffee is crafted to be versatile and dissolves beautifully in both hot and cold liquids.<br/><br/>For a Hot Coffee: Simply add 1-2 teaspoons of coffee powder to a cup of hot water or hot milk, stir until dissolved, and enjoy.<br/><br/>For a Cold Coffee: First, dissolve the coffee powder in a small amount of hot water to create a concentrate. Then, add cold water or chilled milk and ice. Stir vigorously or blend for a perfect, refreshing iced coffee.<br/><br/>Feel free to experiment with the ratios to create your perfect cup, whether it's a bold black coffee or a creamy latte.</div>
            </div>
          )}
        </div>
        {/* Customer Reviews */}
        <div className="info-section">
          <div className="info-header" onClick={() => toggleSection('reviews')}>
            <span>Customer Reviews</span>
            <span className="icon">{openSections.reviews ? <FaMinus /> : <FaPlus />}</span>
          </div>
          {openSections.reviews && (
            <div className="info-content reviews">
              <CustomerReviewSummary
                reviews={allReviews}
                onWriteReview={() => {
                  setEditingReview(null);
                  setShowReviewDrawer(true);
                }}
              />
            </div>
          )}
        </div>

        {/* Review Drawer/Modal */}
        <CustomerReviewDrawer
          open={showReviewDrawer}
          initialData={editingReview}
          onClose={() => setShowReviewDrawer(false)}
          onSubmit={async ({ name, email, rating, comment }) => {
            if (!product?.id) return;
            try {
              if (editingReview) {
                await updateDoc(doc(db, 'reviews', editingReview.id), {
                  userName: name,
                  userEmail: email,
                  rating,
                  review: comment,
                  updatedAt: serverTimestamp(),
                });
                alert("Your review has been updated successfully.");
              } else {
                const docRef = await addDoc(collection(db, 'reviews'), {
                  productId: product.id,
                  userName: name,
                  userEmail: email,
                  rating,
                  review: comment,
                  createdAt: serverTimestamp(),
                });
                const newIds = [...myReviewIds, docRef.id];
                setMyReviewIds(newIds);
                localStorage.setItem('myReviewIds', JSON.stringify(newIds));
                alert("Thank you! Your review has been submitted successfully.");
              }
              setShowReviewDrawer(false);
              setEditingReview(null);
            } catch (err) {
              console.error("Error submitting review:", err);
              alert("Sorry, we couldn't save your review at this time. Please try again later.");
            }
          }}
        />

        {/* Show all reviews below the drawer */}
        <CustomerReviewList 
          reviews={allReviews} 
          myReviewIds={myReviewIds}
          onEdit={(r) => {
            setEditingReview(r);
            setShowReviewDrawer(true);
          }}
        />
      </div>
    </>
  );
}

export default ProductLanding;
