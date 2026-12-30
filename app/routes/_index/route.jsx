/**
 * @file The site root (/), a public page shown outside Shopify Admin. Visits
 * that already name a shop (?shop=...) go straight into the embedded app.
 * Otherwise it shows a short description and a shop-domain form that posts to
 * /auth/login (routes/auth.login). Styled by styles.module.css rather than
 * Polaris, because App Bridge is not loaded here.
 */
import { redirect, Form, useLoaderData } from "react-router";
import { login } from "../../shopify.server";
import styles from "./styles.module.css";

export const loader = async ({ request }) => {
  const url = new URL(request.url);

  if (url.searchParams.get("shop")) {
    throw redirect(`/app?${url.searchParams.toString()}`);
  }

  return { showForm: Boolean(login) };
};

export default function LandingPage() {
  const { showForm } = useLoaderData();

  return (
    <div className={styles.index}>
      <div className={styles.content}>
        <h1 className={styles.heading}>Konvert Speed Booster</h1>
        <p className={styles.text}>
          A Shopify app for understanding and improving your store&apos;s speed.
        </p>
        {showForm && (
          <Form className={styles.form} method="post" action="/auth/login">
            <label className={styles.label}>
              <span>Shop domain</span>
              <input className={styles.input} type="text" name="shop" />
              <span>e.g: my-shop-domain.myshopify.com</span>
            </label>
            <button className={styles.button} type="submit">
              Log in
            </button>
          </Form>
        )}
      </div>
    </div>
  );
}
