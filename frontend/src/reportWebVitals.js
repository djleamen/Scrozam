/**
 * Reports web vitals metrics to a specified callback function.
 * 
 * @param {*} onPerfEntry 
 * @returns {void}
 */

const reportWebVitals = onPerfEntry => {
  if (onPerfEntry && typeof onPerfEntry === 'function') {
    // web-vitals 4 renamed getX() to onX() and replaced FID with INP.
    import('web-vitals').then(({ onCLS, onINP, onFCP, onLCP, onTTFB }) => {
      onCLS(onPerfEntry);
      onINP(onPerfEntry);
      onFCP(onPerfEntry);
      onLCP(onPerfEntry);
      onTTFB(onPerfEntry);
    }).catch(error => console.error('Could not load web-vitals:', error));
  }
};

export default reportWebVitals;
