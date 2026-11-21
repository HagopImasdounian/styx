import {
  redirect,
  type ActionFunction,
  type LoaderFunctionArgs,
  type ActionFunctionArgs,
} from 'react-router';

import {doLogout} from '~/lib/customer.server';
import {validateLocale} from '~/lib/utils';

export const action: ActionFunction = async ({
  context,
  params,
}: ActionFunctionArgs) => {
  validateLocale(params);
  if (!context.customerAccount) {
    throw redirect(params?.locale ? `/${params.locale}` : '/');
  }

  return doLogout(context);
};

export async function loader({params}: LoaderFunctionArgs) {
  validateLocale(params);
  const locale = params.locale;
  return redirect(locale ? `/${locale}` : '/');
}
