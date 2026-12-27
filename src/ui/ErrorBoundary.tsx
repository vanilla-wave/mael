import { Component, type ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Button } from './primitives';
import { font, themed } from './theme';

type Props = { title: string; children: ReactNode };

/** Keeps a crash in one part of the screen from taking down the whole workspace. */
export default class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return <ErrorNotice title={this.props.title} error={this.state.error} retry={() => this.setState({ error: null })} />;
  }
}

function ErrorNotice({ title, error, retry }: { title: string; error: Error; retry: () => void }) {
  const styles = useStyles();
  return (
    <View style={styles.box}>
      <Text style={styles.title}>{title}</Text>
      <Text style={styles.message}>{error.message}</Text>
      <Button label="Попробовать снова" onPress={retry} style={styles.button} />
    </View>
  );
}

const useStyles = themed(({ color, text }) => StyleSheet.create({
  box: { paddingVertical: 32, gap: 8, alignItems: 'flex-start' },
  title: { fontFamily: font.semibold, fontSize: 15, color: color.text },
  message: text.small,
  button: { marginTop: 8 },
}));
