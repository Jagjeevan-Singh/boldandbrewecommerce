import { useEffect } from 'react';
import { matchPath, useLocation } from 'react-router-dom';

import { publicPages, siteName, siteUrl } from '../publicPages';

const defaultImage = document.head.querySelector('meta[property="og:image"]')?.content;

export function PageSeo({ path, title, description, image, type = 'website', noIndex = false }) {
  useEffect(() => {
    const url = path ? `${siteUrl}${path}` : null;
    const pageTitle = title ? `${title} | ${siteName}` : siteName;
    const setMeta = (attribute, name, content) => {
      const selector = `meta[${attribute}="${name}"]`;
      let tag = document.head.querySelector(selector);
      if (!content) {
        tag?.remove();
        return;
      }
      if (!tag) {
        tag = document.createElement('meta');
        tag.setAttribute(attribute, name);
        document.head.append(tag);
      }
      tag.content = content;
    };

    document.title = pageTitle;
    setMeta('name', 'description', description);
    setMeta('name', 'robots', noIndex ? 'noindex' : 'max-image-preview:large');
    setMeta('property', 'og:type', type);
    setMeta('property', 'og:url', url);
    setMeta('property', 'og:title', pageTitle);
    setMeta('property', 'og:description', description);
    setMeta('property', 'og:image', image || defaultImage);
    setMeta('name', 'twitter:title', pageTitle);
    setMeta('name', 'twitter:description', description);
    setMeta('name', 'twitter:image', image || defaultImage);

    let canonical = document.head.querySelector('link[rel="canonical"]');
    if (url && !noIndex) {
      if (!canonical) {
        canonical = document.createElement('link');
        canonical.rel = 'canonical';
        document.head.append(canonical);
      }
      canonical.href = url;
    } else {
      canonical?.remove();
    }
  }, [path, title, description, image, type, noIndex]);

  return null;
}

export default function RouteSeo() {
  const { pathname } = useLocation();
  if (matchPath('/product/:id', pathname)) return null;

  const path = pathname.replace(/\/+$/, '').toLowerCase() || '/';
  const page = Object.hasOwn(publicPages, path) ? publicPages[path] : null;
  if (!page) return <PageSeo noIndex />;

  return <PageSeo path={path} title={page[0]} description={page[1]} />;
}
