import { useSearchParams } from 'react-router-dom';
import './ContactUs.css';

const contactEmail = 'boldandbrew@gmail.com';

export default function ContactUs() {
  const [searchParams] = useSearchParams();
  const submitted = searchParams.get('sent') === '1';

  return (
    <div className="contact-container">
      <h1 className="contact-title">Contact Us</h1>
      <p className="contact-description">
        Have a question about your order or our coffee? Send us a message or email us at{' '}
        <a href={`mailto:${contactEmail}`}>{contactEmail}</a>.
      </p>

      {submitted ? (
        <div className="thank-you-message" role="status">
          <h2>Thank you!</h2>
          <p>We received your message and will reply by email.</p>
        </div>
      ) : (
        <form className="contact-form" action={`https://formsubmit.co/${contactEmail}`} method="post">
          <input type="hidden" name="_subject" value="New website message from Bold & Brew" />
          <input type="hidden" name="_next" value="https://boldandbrew.com/contact?sent=1" />
          <input type="text" name="_honey" hidden tabIndex={-1} autoComplete="off" />

          <div className="form-group-2">
            <label htmlFor="contact-name">Your Name</label>
            <input name="name" id="contact-name" autoComplete="name" maxLength={120} required />
          </div>
          <div className="form-group-2">
            <label htmlFor="contact-email">Your Email</label>
            <input name="email" id="contact-email" type="email" autoComplete="email" maxLength={254} required />
          </div>
          <div className="form-group-2">
            <label htmlFor="contact-message">Message</label>
            <textarea name="message" id="contact-message" rows={6} maxLength={5000} required />
          </div>
          <button type="submit" className="contact-button">Send Message</button>
        </form>
      )}
    </div>
  );
}
